---
name: doc-coauthoring
description: "Verify a document with a fresh reader. Predict the questions a reader must be able to answer after reading, ask each one of a sub-agent that sees only the document and the question, then fix what it gets wrong. Use when a draft already exists and the question is whether it works for someone who did not write it, not when the task is still to gather context or draft."
---

# Verify a document with a fresh reader

A document is finished when a reader can act on it, not when the author runs out of edits. The only reliable test of that is somebody who has no access to the author's intent: give them the document and the question, and see whether the answer is in the text.

The author is the worst available reader. Everything they know about the project is already loaded, so gaps read as obvious and ambiguous passages read as clear — they fill in the missing context without noticing. Re-reading your own draft confirms that the words match what you meant. It cannot tell you whether they mean that to anyone else.

## Why a fresh reader beats re-reading your draft

- The author cannot see their own blind spots, because the blind spot is the thing they never thought to write down.
- Familiarity hides ambiguity: a sentence that took an hour to get right reads as precise to the person who chose the words.
- A reader's confusion is observable. "Does this work?" is an opinion; "the reader answered this question wrongly" is evidence.
- Assumed context is invisible to whoever holds it. A reader without it will either say so or silently invent the wrong meaning — both are findings.

## Choose the questions first

Do not test the document against what the author wanted to say. Test it against what a reader must be able to answer after reading it.

- Start from the reader's job: what decisions they need to make, what they need to do next, what they must be able to repeat to somebody else.
- Write 5–10 questions a real reader would ask when they open the document — questions asked of the document, not about how it was made.
- Keep each question answerable from the document alone. If it needs a conversation, that is a finding about the document, not a bad question.
- Include the questions whose answers the document assumes rather than states: scope, who this is for, what has already been decided, what was rejected and why.
- Make at least one question ask what the document does not cover, so that silence is testable.
- Phrase questions the way a reader would, not the way the document's sections are titled.

## Run the test

For each question, invoke a sub-agent with just the document content and the question.

Nothing else. No summary of what the doc is for, no author notes, no history of the discussion, no hint about where to look. Handing over context defeats the test, because the whole point is to measure what the text alone supports.

Classify each answer:

- **Right** — the answer is in the document and the reader found it.
- **Wrong** — the answer is in the document but the reader misread it. The wording carries the fault.
- **Missing** — the reader could not answer, guessed, or invented something plausible. The document does not say it.

Wrong and missing are both defects, and they are fixed differently. A wrong answer usually means the sentence is ambiguous, buried, or contradicted elsewhere. A missing answer means the required information was never written down.

Then run a second pass with wider questions, again against the document alone:

- What in this document is ambiguous or unclear?
- What context does it assume the reader already has?
- Are there internal contradictions or inconsistencies?
- What would you need to know before you could act on this?

## The exit gate

When a fresh reader consistently answers questions correctly and doesn't surface new gaps or ambiguities, the doc is ready.

"Consistently" means across questions and independent of which reader you use. One clean pass proves a reader got lucky; two clean passes are evidence that the answer is in the text. Any new ambiguity surfacing reopens the gate — that is information, not noise.

When the gate fails, fix the document, not the test. Rewrite the ambiguous passage, add the missing context, cut the sentence that assumes too much. Then re-run against a fresh reader: never hand the failing reader the previous conversation to "confirm" the fix, since they now know too much to be a reader.

## Before calling it done

- The author still owes the document a final read. Passing the reader test proves the document is answerable, not that its facts, links, and numbers are right.
- Keep the questions. They are the regression test for the next revision — a document that passes once will fail again after a substantial edit.
- Update the document as feedback arrives from real readers, and use appendices for depth without bloating the main text.
