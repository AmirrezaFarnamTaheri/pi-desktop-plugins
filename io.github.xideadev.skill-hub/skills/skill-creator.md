---
name: skill-creator
description: "Optimise a skill's description by measuring its trigger rate against a held-out query set. Use when a skill fires too rarely or too eagerly, or when you need evidence that a rewritten description actually routes better than the old one."
---

# Optimise the description by measuring it

The description field in the frontmatter is the primary mechanism that determines whether the router invokes a skill. Everything else in the file only runs after that decision has already been made, so the description is the only part of a skill that can be optimised against evidence.

This is the loop: write queries, measure the trigger rate, revise the description, re-measure on held-out queries. Assumptions about phrasing are cheap to make and expensive to trust — a description that sounds clearer often routes worse.

## How triggering works

Understanding the mechanism helps design better eval queries. Skills appear in the router's available-skills list with their name + description, and it decides whether to consult a skill based on that description. The important thing to know is that the router only consults skills for tasks it cannot easily handle on its own — simple, one-step queries like "read this PDF" may not trigger a skill even if the description matches perfectly, because it can handle them directly with basic tools. Complex, multi-step, or specialised queries reliably trigger skills when the description matches.

This means your eval queries should be substantive enough that the router would actually benefit from consulting a skill. Simple queries like "read file X" are poor test cases — they will not trigger skills regardless of description quality.

## 1. Generate trigger eval queries

Create 20 eval queries — a mix of should-trigger and should-not-trigger. Save as JSON:

```json
[
  {"query": "the user prompt", "should_trigger": true},
  {"query": "another prompt", "should_trigger": false}
]
```

The queries must be realistic and something a user would actually type. Not abstract requests, but requests that are concrete and specific and have a good amount of detail. For instance, file paths, personal context about the user's job or situation, column names and values, company names, URLs. A little bit of backstory. Some might be in lowercase or contain abbreviations or typos or casual speech. Use a mix of different lengths, and focus on edge cases rather than making them clear-cut (the user will get a chance to sign off on them).

Bad: `"Format this data"`, `"Extract text from PDF"`, `"Create a chart"`

Good: `"ok so my boss just sent me this xlsx file (its in my downloads, called something like 'Q4 sales final FINAL v2.xlsx') and she wants me to add a column that shows the profit margin as a percentage. The revenue is in column C and costs are in column D i think"`

For the **should-trigger** queries (8-10), think about coverage. You want different phrasings of the same intent — some formal, some casual. Include cases where the user does not explicitly name the skill or file type but clearly needs it. Throw in some uncommon use cases and cases where this skill competes with another but should win.

For the **should-not-trigger** queries (8-10), the most valuable ones are the near-misses — queries that share keywords or concepts with the skill but actually need something different. Think adjacent domains, ambiguous phrasing where a naive keyword match would trigger but shouldn't, and cases where the query touches on something the skill does but in a context where another tool is more appropriate.

The key thing to avoid: do not make should-not-trigger queries obviously irrelevant. "Write a fibonacci function" as a negative test for a PDF skill is too easy — it does not test anything. The negative cases should be genuinely tricky.

## 2. Review the set before spending anything on it

Show the eval set to the user and let them edit queries, flip should-trigger, add and remove entries. This step matters — bad eval queries lead to bad descriptions.

## 3. Run the measurement loop

This needs a way to ask a router "would you invoke this skill for this query", and the router to ask is our own.

Split the eval set into 60% train and 40% held-out test. Evaluate the current description on both, running each query 3 times to get a reliable trigger rate rather than a coin flip masquerading as a signal. Then revise the description based on what failed, and re-evaluate each new description on both train and test, iterating a handful of times.

Take the best description from the run, and select it by test score rather than train score to avoid overfitting. A description tuned until the training queries all fire has usually just memorised their wording.

## 4. Apply the result

Update the skill's frontmatter description with the winning text. Show the user before/after and report the scores.

## What to watch for

- **A miss on a near-miss is the finding, not noise.** A false trigger on a query that shares vocabulary but needs something else is the failure mode that costs real invocations.
- **3 runs, not 1.** A single run of a stochastic router cannot distinguish 70% from 85%.
- **Held-out or it did not happen.** If the split leaks, the number you report is meaningless.
- **The body is not the target.** If queries miss badly because the description promises something the skill does not do, fix the skill, not the description.
