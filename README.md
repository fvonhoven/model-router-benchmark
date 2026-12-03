# model-router-benchmark

## What this is

A small library that talks to Anthropic and OpenAI through one interface, picks a model per request based on how hard the request looks and how much you are willing to pay, and falls back to the next model when a provider fails. It ships with a benchmark that measures, per task type, how much accuracy each model buys per dollar, and then scores the router's policy against always using the best or the cheapest model.

## The problem it solves

Model prices differ by 20x or more (gpt-4o-mini is $0.15 per million input tokens, claude-sonnet-4-5 is $3.00) and the expensive models are not better at everything. A sentiment label or a one-line summary is the same from a cheap model. A five-step word problem often is not. Teams usually pick one model for a whole product, which means either overpaying for easy traffic or getting wrong answers on hard traffic.

Two things make it hard to do better. First, each provider has its own request and response format, its own tool call encoding, and its own error codes, so switching models mid-request needs an abstraction layer. Second, you cannot route well without knowing where each model actually fails, which needs a benchmark with graders that do not involve a human or another model.

This repo builds both pieces with no dependencies so the mechanism is visible: what the SDKs do, what a router decides and why, and what the numbers look like.

## How it works

```
                 request (system, messages, maxTokens)
                                |
                                v
   +--------------------- src/classify.ts ----------------------+
   | heuristic score: length, code, reasoning cues, schema       |
   | borderline score and a classifier client given? ask haiku  |
   +------------------------------------------------------------+
                                |  complexity: simple / moderate / complex
                                v
   +---------------------- src/router.ts -----------------------+
   | drop models whose worst-case cost exceeds the ceiling      |
   | pick the first model in the chain with tier >= complexity  |
   | call it; on rate_limit / timeout / server / malformed:      |
   |   retry with backoff, then move to the next model          |
   | log { classification, excluded, chosen, reason, attempts } |
   +------------------------------------------------------------+
                |                                 |
                v                                 v
   src/providers/anthropic.ts           src/providers/openai.ts
   fetch -> /v1/messages                fetch -> /v1/chat/completions
   content blocks -> text + toolCalls   choices[0].message -> text + toolCalls
   usage.input_tokens / output_tokens   usage.prompt_tokens / completion_tokens
                |                                 |
                +---------- src/errors.ts --------+
                  ProviderError { kind, retryable, status }
```

Part 1, the router:

- `src/types.ts` defines `ChatRequest`, `ChatResponse`, `ToolCall` and `ChatClient`. Everything above the provider layer takes a `ChatClient` function as an argument.
- `src/providers/anthropic.ts` and `src/providers/openai.ts` map to and from each REST API. Anthropic returns tool arguments as an object inside a `tool_use` block; OpenAI returns them as a JSON string inside `tool_calls[].function.arguments`. Both become `ToolCall.args` objects. `src/providers/http.ts` does the POST, the timeout via `AbortController`, and the status code mapping.
- `src/errors.ts` has one `ProviderError` with a `kind` of `rate_limit`, `auth`, `timeout`, `server`, `bad_request` or `malformed_response`. The first, third, fourth and last are retryable. A 200 with an empty or non-JSON body is `malformed_response`.
- `src/classify.ts` scores a request: medium or long input, code present (fences, `function`, arrow functions), reasoning cues (`step by step`, `how many`, `average`, ...), several numeric quantities alongside those cues, and a required output schema (`JSON`, `keys`). Score 0 to 1 is simple, 2 to 3 moderate, 4 and up complex. Scores of exactly 1 or 3 are borderline; if you pass a classifier client, those requests get one short haiku call.
- `src/models.ts` lists the chain, cheapest first, each with a capability tier. `src/router.ts` filters by the cost ceiling (input tokens estimated at four characters each, output at the full `maxTokens`), picks the first affordable model whose tier covers the complexity, and walks forward through the chain on retryable errors. Every decision returns a `RouteDecision` with the reason string and the attempt log.

Part 2, the benchmark:

- `data/tasks/` holds 40 tasks in five files: 8 classification, 8 extraction to JSON, 8 one-sentence summarization, 8 code fixes, 8 multi-step reasoning problems with a numeric answer.
- `src/graders.ts` grades each task with code, not with a model: exact match (normalized), JSON field match (parsed from a fence or from prose, typed comparison), contains-all-keywords, last-number-in-output with a tolerance, and a code grader that runs the produced function against fixed inputs inside `node:vm` with a 500 ms timeout. The sandbox has no `require`, `process` or `fetch`. A function that throws or loops forever is a failed grade, not a crashed harness.
- `src/benchmark.ts` runs every task against every model, computes accuracy, mean latency, cost per task (real token counts times list price) and quality per dollar (accuracy divided by cost per task), then scores three strategies by table lookup over the same results: the router's policy, always the most accurate model, always the cheapest.
- `src/providers/replay.ts` serves recorded responses keyed by `<model>|<taskId>` when no API keys are present, and records fresh ones when they are.
- `scripts/measure.ts` prints everything below. `scripts/demo.ts` routes three requests and shows a rate limit retry, a provider outage fallback, and a cost ceiling.

## Results


Model note: the numbers below were measured with claude-sonnet-4-5 and claude-haiku-4-5 (and gpt-4o-mini where shown) before Anthropic retired the 4.5 models on November 30, 2026. The code now defaults to claude-sonnet-5-5 and claude-haiku-5-5 at their current list prices, so a fresh `npm run measure` will produce different cost figures. These tables stay until it is re-run.

Live, 2026-11-19: 160 real calls (40 tasks x 4 models) at temperature 0, graded by code, recorded to `data/replay/replay.json`. Token counts are the providers' reported usage and latencies are measured wall time. `npm run measure` with no keys replays that recording and prints these tables.

How to read the first table: each row is one model on one task type (8 tasks each, 40 for the `all` rows). Accuracy is the share of tasks the programmatic grader passed. Cost per task is the mean of real token counts times list price. Quality per dollar is accuracy divided by cost per task, which reads as "correct answers per dollar spent". It rewards cheapness heavily, so read it next to the accuracy column, not instead of it.

Per task type per model:

| task type      | model             | n  | accuracy | mean latency ms | cost per task | quality per dollar |
|----------------|-------------------|----|----------|-----------------|---------------|--------------------|
| classification | gpt-4o-mini       | 8  | 100.0%   | 891             | $0.00001      | 97146              |
| classification | claude-haiku-4-5  | 8  | 87.5%    | 473             | $0.00008      | 10370              |
| classification | gpt-4o            | 8  | 100.0%   | 654             | $0.00017      | 5872               |
| classification | claude-sonnet-4-5 | 8  | 100.0%   | 1366            | $0.00025      | 4010               |
| extraction     | gpt-4o-mini       | 8  | 87.5%    | 1103            | $0.00004      | 24407              |
| extraction     | claude-haiku-4-5  | 8  | 87.5%    | 751             | $0.00035      | 2467               |
| extraction     | gpt-4o            | 8  | 75.0%    | 903             | $0.00064      | 1172               |
| extraction     | claude-sonnet-4-5 | 8  | 75.0%    | 1740            | $0.00107      | 702                |
| summarization  | gpt-4o-mini       | 8  | 100.0%   | 1008            | $0.00004      | 25506              |
| summarization  | claude-haiku-4-5  | 8  | 100.0%   | 792             | $0.00031      | 3221               |
| summarization  | gpt-4o            | 8  | 100.0%   | 906             | $0.00065      | 1527               |
| summarization  | claude-sonnet-4-5 | 8  | 100.0%   | 1976            | $0.00096      | 1044               |
| code_fix       | gpt-4o-mini       | 8  | 87.5%    | 1043            | $0.00004      | 23368              |
| code_fix       | claude-haiku-4-5  | 8  | 87.5%    | 700             | $0.00035      | 2478               |
| code_fix       | gpt-4o            | 8  | 100.0%   | 840             | $0.00065      | 1535               |
| code_fix       | claude-sonnet-4-5 | 8  | 100.0%   | 1727            | $0.00108      | 926                |
| reasoning      | gpt-4o-mini       | 8  | 62.5%    | 4035            | $0.00020      | 3118               |
| reasoning      | claude-haiku-4-5  | 8  | 100.0%   | 1942            | $0.00110      | 905                |
| reasoning      | gpt-4o            | 8  | 75.0%    | 2927            | $0.00341      | 220                |
| reasoning      | claude-sonnet-4-5 | 8  | 100.0%   | 3407            | $0.00371      | 270                |
| all            | gpt-4o-mini       | 40 | 87.5%    | 1616            | $0.00006      | 13534              |
| all            | claude-haiku-4-5  | 40 | 92.5%    | 932             | $0.00044      | 2095               |
| all            | gpt-4o            | 40 | 90.0%    | 1246            | $0.00111      | 814                |
| all            | claude-sonnet-4-5 | 40 | 95.0%    | 2043            | $0.00141      | 673                |

Routing strategies over the same 40 tasks:

| strategy                        | accuracy | total cost | cost per task | mean latency ms | model share                                    |
|---------------------------------|----------|------------|---------------|-----------------|------------------------------------------------|
| router (heuristic policy)       | 97.5%    | $0.0339    | $0.00085      | 1396            | gpt-4o-mini 24, gpt-4o 12, claude-sonnet-4-5 4 |
| always best (claude-sonnet-4-5) | 95.0%    | $0.0565    | $0.00141      | 2043            | claude-sonnet-4-5 40                           |
| always cheapest (gpt-4o-mini)   | 87.5%    | $0.0026    | $0.00006      | 1616            | gpt-4o-mini 40                                 |

What the run shows:

- The router beat always-best. It scored 97.5% for $0.0339, against 95.0% for $0.0565 sending everything to claude-sonnet-4-5: 2.5 points better for 60% of the cost. That is possible because the best model differs by task type. Sonnet missed two of eight extractions; gpt-4o-mini, which the router uses for simple tasks, missed one. The router's only miss in 40 tasks is gpt-4o-mini on `ext-03`.
- claude-haiku-4-5 is the value pick among single models: 92.5% at $0.00044 per task, the fastest mean latency (932 ms), and 8 of 8 on reasoning.
- Every OpenAI reasoning miss is a budget miss. All five failures (three for gpt-4o-mini, two for gpt-4o) hit the 400 output token limit mid-derivation and never wrote the `Answer:` line; both Claude models finished every reasoning task inside the limit. On these tasks the OpenAI models' accuracy is a measure of verbosity under a cap, and the failure list says so.
- Some failures are the grader being strict, not the model being wrong. On `ext-02` and `ext-03`, three of the four models returned "review the Q2 budget" and "Dr. Elena Vasquez" where the expected values are "Q2 budget" and "Elena Vasquez". The grader is exact match and the expected values are unchanged.
- One grader was fixed after the run. `sum-04` required the keyword "drought", which does not appear in the source text ("a third consecutive dry summer"), and all four models failed it. The keyword is now "dry", and the tables above are rescored from the same recorded answers. Before the fix, every model scored 87.5% on summarization and 2.5 points lower overall.

Every failure, with the grader's detail:

```
- gpt-4o-mini ext-03: field "name": expected "Elena Vasquez", got "Dr. Elena Vasquez"
- gpt-4o-mini code-07: case 1 args [""]: expected 0, got 1
- gpt-4o-mini rsn-06: expected 2, got 1; output stopped at the 400 token limit
- gpt-4o-mini rsn-07: expected 110, got 3; output stopped at the 400 token limit
- gpt-4o-mini rsn-08: expected 12, got 8; output stopped at the 400 token limit
- claude-haiku-4-5 cls-08: expected "shipping", got "refund"
- claude-haiku-4-5 ext-02: field "topic": expected "Q2 budget", got "review the Q2 budget"
- claude-haiku-4-5 code-07: case 1 args [""]: expected 0, got 1
- gpt-4o ext-02: field "topic": expected "Q2 budget", got "review the Q2 budget"
- gpt-4o ext-03: field "name": expected "Elena Vasquez", got "Dr. Elena Vasquez"
- gpt-4o rsn-05: expected 1158, got 1.157625; output stopped at the 400 token limit
- gpt-4o rsn-07: expected 110, got 6; output stopped at the 400 token limit
- claude-sonnet-4-5 ext-02: field "topic": expected "Q2 budget", got "review the Q2 budget"
- claude-sonnet-4-5 ext-03: field "name": expected "Elena Vasquez", got "Dr. Elena Vasquez"
```

Heuristic classifier, task type to complexity: classification 8 simple; extraction 8 simple; summarization 8 simple; code_fix 8 moderate; reasoning 4 complex and 4 moderate.

`npm run demo` output (replay of the same recording; sections 2 to 4 inject simulated failures):

```
mode: replay (recorded 2026-11-19T20:29:02.473Z)

1. Three requests through the default policy

task cls-02 (classification): Classify the sentiment of this product review as positive, negative, or neutral. Reply wit
  classified: simple (score 0)
  chosen:     gpt-4o-mini because simple task needs tier 1; gpt-4o-mini is the cheapest affordable model at tier 1
  chain:      gpt-4o-mini -> claude-haiku-4-5 -> gpt-4o -> claude-sonnet-4-5
  attempt:    gpt-4o-mini #0 ok
  answer:     Negative  [67 in / 1 out, 807ms]

task code-04 (code_fix): This JavaScript function has a bug. Return the corrected function only, in a code block, k
  classified: moderate (score 2: code present)
  chosen:     gpt-4o because moderate task needs tier 2; gpt-4o is the cheapest affordable model at tier 2
  chain:      gpt-4o -> claude-sonnet-4-5 -> gpt-4o-mini -> claude-haiku-4-5
  attempt:    gpt-4o #0 ok
  answer:     }  [101 in / 57 out, 864ms]

task rsn-01 (reasoning): A train travels 180 km in 2.5 hours, then another 120 km in 1.5 hours. What is its average
  classified: complex (score 4: 3 reasoning cues, 4 quantities)
  chosen:     claude-sonnet-4-5 because complex task needs tier 3; claude-sonnet-4-5 is the cheapest affordable model at tier 3
  chain:      claude-sonnet-4-5 -> gpt-4o-mini -> claude-haiku-4-5 -> gpt-4o
  attempt:    claude-sonnet-4-5 #0 ok
  answer:     Answer: 75  [79 in / 159 out, 2464ms]

2. Rate limit on the chosen model, then success on retry

  classified: simple (score 0)
  chosen:     gpt-4o-mini because simple task needs tier 1; gpt-4o-mini is the cheapest affordable model at tier 1
  chain:      gpt-4o-mini -> claude-haiku-4-5 -> gpt-4o -> claude-sonnet-4-5
  attempt:    gpt-4o-mini #0 retry (openai rate_limit (HTTP 429): rate limited (simulated)), backoff 200ms
  attempt:    gpt-4o-mini #1 ok

3. Provider down: every OpenAI call fails, the chain moves to Anthropic

  classified: moderate (score 2: code present)
  chosen:     gpt-4o because moderate task needs tier 2; gpt-4o is the cheapest affordable model at tier 2
  chain:      gpt-4o -> claude-sonnet-4-5 -> gpt-4o-mini -> claude-haiku-4-5
  attempt:    gpt-4o #0 retry (openai server (HTTP 503): service unavailable (simulated)), backoff 200ms
  attempt:    gpt-4o #1 fallback (openai server (HTTP 503): service unavailable (simulated))
  attempt:    claude-sonnet-4-5 #0 ok
  served by:  claude-sonnet-4-5

4. Cost ceiling of $0.005 per request excludes the tier 3 model for a reasoning task

  classified: complex (score 4: 3 reasoning cues, 4 quantities)
  excluded:   claude-sonnet-4-5: estimated $0.00618 exceeds ceiling $0.00500
  chosen:     gpt-4o because complex task needs tier 3; nothing affordable reaches it, using the strongest affordable model gpt-4o (tier 2)
  chain:      gpt-4o -> gpt-4o-mini -> claude-haiku-4-5
  attempt:    gpt-4o #0 ok
```

## Design decisions

1. Graders are code, not a judge model. The obvious option for summarization and code tasks is to ask a strong model to grade. That makes the benchmark cost as much as the run and puts the judge's biases into the table. Keyword checks and fixed-input execution are cruder but deterministic, free, and auditable by reading `data/tasks/`. The price is that summarization grades are lenient (any sentence with the three keywords passes), which is why that column is flat.

2. The router's policy is evaluated by table lookup, not by re-running. `evaluateStrategies` classifies each task, asks `selectModel` which model it would pick, and reads that model's recorded result. This makes the strategy comparison exact and free, and it means the same numbers are reproducible offline. The cost is that the fallback path is never exercised in the evaluation (no provider fails in a replay), so it is tested separately in `src/router.test.ts` and shown in the demo.

3. Complexity is a heuristic score with an optional model escalation, not a model call per request. A haiku call per request would cost roughly as much as answering the simple tasks themselves and add a round trip. The heuristic is a few regexes and is wrong in known ways (it counts quantities, so a short word problem can score as moderate). Borderline scores can be escalated to a haiku call when a client is supplied; the default is off so the router's overhead is zero.

4. Cost ceilings use the worst-case estimate: full `maxTokens` of output at list price. An expected-value estimate would admit more models but could overspend on the exact requests where a ceiling matters. If the ceiling excludes every model that covers the complexity, the router takes the strongest affordable one and says so in the reason string instead of refusing.

5. One error class with a `kind` field rather than a class per kind. The router only branches on `retryable`, the tests only assert on `kind`, and a single constructor keeps both provider modules to one mapping function each. Subclasses would add five files and no behavior.

## When not to use this

- Your traffic is all one kind. If every request is a code review or every request is a label, benchmark once, pick one model, and delete the router.
- You need the streaming or tool-use loop of a real SDK. This client sends one request and normalizes one response; it does not stream tokens or run the tool call round trip.
- The tasks cannot be graded by code. Open-ended writing, judgment calls and anything where "correct" needs a human are outside what this harness can score, and a keyword grader will give you a confident wrong table.
- 40 tasks is a smoke test, not a study. Differences of one task (12.5 points per row here) are noise. Use the harness to catch large gaps, then grow the task set before trusting small ones.
- Prices or model lists change often. The tiers in `src/models.ts` are a policy you set by hand; nothing here re-tiers models automatically when a new one is released.

## Running it

Requires Node 22.18 or newer. No install is needed to run the code; `npm install` is only for `npm run typecheck`.

```
npm test          # 45 tests, offline, no keys
npm run measure   # benchmark over data/replay/ (offline) or live with keys, prints the tables
npm run demo      # routes three requests and shows retry, fallback and a cost ceiling
```

Environment variables (see `.env.example`): `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` together switch `measure` and `demo` to live mode and re-record `data/replay/replay.json`. `MODEL_TIMEOUT_MS` sets the per-call HTTP timeout (default 60000). Per-task results from the last run are written to `runs/latest.jsonl`.

## Cost

List prices as of 2026-09 from `src/pricing.ts` (prices change; update that file). A full benchmark is 160 calls (40 tasks x 4 models). Token counts from the 2026-11-19 live run:

- gpt-4o-mini: 3,257 x $0.15 / 1M + 3,496 x $0.60 / 1M = $0.00049 + $0.00210 = $0.0026
- claude-haiku-4-5: 3,358 x $1.00 / 1M + 2,860 x $5.00 / 1M = $0.00336 + $0.01430 = $0.0177
- gpt-4o: 3,257 x $2.50 / 1M + 3,611 x $10.00 / 1M = $0.00814 + $0.03611 = $0.0443
- claude-sonnet-4-5: 3,358 x $3.00 / 1M + 3,095 x $15.00 / 1M = $0.01007 + $0.04643 = $0.0565
- total: $0.1210 per full live run

Output is 82% of that, and the reasoning tasks carry most of the output. The optional haiku classifier adds one call of about 100 input and 1 output token per borderline request, under $0.0002 each.
