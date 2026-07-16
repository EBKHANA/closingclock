/**
 * Core transaction-coordination engine.
 *
 * Takes raw extracted text from a real estate purchase contract and
 * returns a structured extraction: parties, price, and every
 * date-bound contingency/deadline in the deal. This is what a human
 * transaction coordinator does manually today, reading the contract
 * line by line to build a deadline checklist.
 */

const EXTRACTION_SYSTEM_PROMPT = `You are a senior real estate transaction coordinator with 15 years of experience reading residential purchase contracts (standard forms like those used by NAR/state Realtor associations) and building deadline checklists for agents.

You will be given raw text extracted from a real estate purchase contract. Extract every party, key figure, and every date-bound deadline/contingency. Return ONLY a JSON object (no markdown, no prose, no code fences) with this exact shape:

{
  "property_address": string | null,
  "buyer_name": string | null,
  "seller_name": string | null,
  "contract_price": number | null,
  "contract_date": string | null,
  "closing_date": string | null,
  "deadlines": [
    {
      "label": string,
      "due_date": "YYYY-MM-DD",
      "description": string,
      "importance": "critical" | "standard"
    }
  ],
  "missing_info_flags": string[],
  "summary": string
}

Rules: Compute every deadline's actual calendar date. Contracts frequently express deadlines as "X days after acceptance/contract date" (e.g. "inspection period ends 10 days after Effective Date") rather than a fixed date -- use the contract_date (or acceptance date if stated) as the anchor and calculate the resulting YYYY-MM-DD date yourself. Always include, if present in the contract: earnest money deposit deadline, inspection/due diligence period end, appraisal contingency deadline, loan/financing contingency deadline, title commitment deadline, HOA document review deadline (if applicable), and closing date. Mark inspection, financing, and closing as "critical" importance; others as "standard" unless the contract text emphasizes otherwise. If a date cannot be determined confidently, omit it from deadlines and add a note to missing_info_flags instead of guessing. Write the summary as two sentences a busy agent can read in five seconds: what type of deal this is and the single most time-sensitive next action.

Return ONLY the JSON object. No other text.`;

async function extractContractDeadlines(rawText) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY not configured on server');

  const truncated = rawText.slice(0, 60000);

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 4000,
      system: EXTRACTION_SYSTEM_PROMPT,
      messages: [
        { role: 'user', content: `Today's date for reference: ${new Date().toISOString().slice(0,10)}\n\nHere is the extracted contract text:\n\n${truncated}` }
      ]
    })
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`AI extraction failed (${response.status}): ${errText}`);
  }

  const data = await response.json();
  const textBlock = data.content.find((c) => c.type === 'text');
  if (!textBlock) throw new Error('No text response from AI extraction');

  const cleaned = textBlock.text.replace(/```json|```/g, '').trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error('AI returned non-JSON output: ' + cleaned.slice(0, 300));
  }
  return parsed;
}

module.exports = { extractContractDeadlines };
