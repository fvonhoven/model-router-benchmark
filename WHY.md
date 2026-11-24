# Why it is built this way

## Tradeoffs I took on purpose

The repo was built without API keys, so the first Results table was 160 hand-written responses in which the cheap models failed where I expected them to: arithmetic with a trap, code with an edge case, a number typed as a string. The live run kept one of those guesses and broke the rest. The code edge case (an empty string) did catch gpt-4o-mini and claude-haiku-4-5. No model returned a number as a string, the OpenAI models missed reasoning tasks by running out of output tokens rather than by falling for a trap, and the router ended up more accurate than always using the strongest model. That is the argument for measuring instead of authoring, and the README now shows the live numbers.

The router evaluation is a lookup over the benchmark run, not a second set of calls. Every strategy sees the same model output for a task, and it costs nothing. It also means the evaluation never exercises retries or fallback; tests and the demo cover those.

Graders are code only. A judge model would have let me include open-ended tasks, but then the benchmark would have a hidden dependency on the judge's quality and price. I kept to tasks a regex, a JSON parser or a sandboxed function call can grade, and accepted that summarization grading is lenient as a result.

The code grader uses `node:vm` with a timeout rather than a bare `new Function`. `new Function` cannot be interrupted, so one infinite loop would hang the run. `vm.Script.runInNewContext` with `timeout` terminates the script, and running the test cases inside that script keeps the guard around the calls. It is a mistake boundary against wrong code, not a security boundary against hostile code.

The complexity classifier is deliberately dumb. It is a handful of regexes and a threshold, and it misroutes four of the eight reasoning tasks to the mid tier because they contain fewer than three numbers. I left that in the results and explained it rather than tuning the regexes to the task set, because a classifier tuned to its own benchmark tells you nothing.

## What I would do differently with more time

Run it live, several times, and report variance. Forty tasks with eight per type means a single wrong answer moves a cell by 12.5 points. The useful version has at least 30 tasks per type and three runs per model.

Learn the tiers from the table instead of declaring them. Right now `src/models.ts` says sonnet is tier 3 by fiat. The benchmark produces enough information to assign each model the highest complexity it clears at some accuracy threshold, per task type, and let the router use that.

Add the tool call round trip. The client normalizes tool calls from both providers but does not send tool results back, which is the part where the two APIs diverge most (Anthropic's `tool_result` content blocks versus OpenAI's `tool` role messages).

Record latency percentiles, not means. The tail is what a router with a fallback chain actually feels.
