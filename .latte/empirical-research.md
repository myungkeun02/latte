# Empirical research

How to find out what is true before building on it.

## Sources
- Primary over hearsay: source code, docs of the installed version, real logs, a run you made. A blog or a model's memory is a lead, not evidence.
- Vendor CLIs change often. Check flags and output formats against the installed version, and record version and date.
- Separate observed, inferred and assumed.

## Experiments
- Name the riskiest assumption and write the smallest experiment that could prove it wrong.
- Decide the pass and fail criteria before running it. Keep the finding, throw the prototype away.

## Bugs
- Reproduce first: no fix without an observed failure from a real log, input or test.
- Explain the mechanism from cause to symptom. "It went away" is not a diagnosis.
- After the fix, look for the same mistake elsewhere.

## Performance
- Measure before optimizing, and state the workload and the machine.
- Compare interleaved (before, after, after, before), never all of one and then the other.
- Report the median, the spread and the number of runs. A difference inside the noise is no difference.

## Model behavior
- One good answer proves little. Compare prompts and models on the same fixed cases and read the failures by hand.
