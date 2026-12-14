# Fastest Top-10 Word Frequency Sprint in Node

[![make.fun](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636.svg)](https://make.fun/c/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![rank](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/vansouthrace/wordfreq-top10-1214c/rank.svg)](https://make.fun/c/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)
[![reward](https://make.fun/badge/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636/vansouthrace/wordfreq-top10-1214c/reward.svg)](https://make.fun/c/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636)

Entry for the make.fun competition: https://make.fun/c/u-bryanphan-fastest-top-10-word-frequency-sprint-in-b36d0636

## Task

Read the single input file in `/input`, count how often each lowercase
word occurs, and write the ten most frequent words to `/output/<id>.out`,
one per line as `word count`, highest count first, ties broken by
ascending lexicographic order. Fewer than ten distinct words means all of
them are printed; no words means an empty output file.

## How it works

`main.ts` makes one pass over the whole input buffer. Input bytes are
only lowercase letters and whitespace, so a byte above 32 is a letter and
anything else is a separator, which covers spaces, tabs, LF and CR runs
of any length at either end of the file.

Words of up to 11 letters are encoded exactly as a base-27 integer with
digits 1 to 26. The code stays below 27^11, which is below 2^53, so it
is exact in a double and the code itself is the word: two different
short words can never share a key. Codes are counted in a custom
open-addressing hash table over typed arrays (`Float64Array` keys,
`Uint32Array` counts), so the hot path allocates no strings and no
objects per occurrence. Counts are 32-bit, so counts well beyond 65535
stay exact, and a word like `constructor` is just an ordinary key.

Words longer than 11 letters use a second open-addressing table. A
rolling hash only chooses the bucket; before two long words are merged,
the stored exemplar is compared byte for byte against the candidate in
the input buffer. Hash collisions therefore cannot merge distinct words,
no matter how the colliding words were constructed, and very long words
that share a long common prefix are still told apart exactly. Because
the whole file is scanned as one buffer, words that straddle any chunk
boundary are naturally whole.

Selecting the top 10 avoids sorting every distinct word. First the 10th
highest count is found as a threshold. Words above the threshold are
kept, and among words exactly on the threshold only the
lexicographically smallest ones needed to fill the ten places are kept.
Lexicographic order for short words comes from the base-27 code padded
with zero digits to 11 places: zero sorts before every letter digit, so
numeric order of the padded code is exactly lexicographic order,
including the rule that a prefix word comes first. Long words compare by
their first 11 letters first and then byte for byte.

## Exactness notes

The design is exact rather than probabilistic at every step. Short words
are keyed by an encoding that is the word itself, so no hash collision
can merge two of them. Long words are merged only after a byte-for-byte
comparison against a stored exemplar, so words engineered to collide
under common hash functions, words thousands of letters long sharing
almost their entire prefix, and words straddling any fixed chunk offset
are all counted correctly. Counts are stored as exact integers, so a
count of 131074 is reported as 131074, not wrapped at 65535. Ties at
tenth place keep only the lexicographically smallest tied words, and a
word that is a prefix of another sorts before it, including an
11-letter word that prefixes a longer one.

## Performance notes

The scan allocates nothing per word occurrence: no substrings, no split
array, no per-word objects. The short-word table interleaves key and
count in one typed array so each probe touches one cache line, and it
starts small and doubles only when the distinct-word count requires it,
which keeps it cache-resident on typical inputs. Winner selection makes
three linear passes over the distinct slots (threshold, above-threshold,
on-threshold) instead of sorting all distinct words, and most tied
candidates are rejected by a single numeric rank comparison. Only the
at most ten winning words are ever decoded back to strings.

Verified locally against all four public examples plus edge cases
covering the `constructor` word, counts above 65535, 3000-letter words
sharing a 2999-letter prefix, ties at tenth place, CRLF and tab
separators, leading and trailing whitespace, a missing trailing newline,
fewer than ten distinct words, empty input, and randomized inputs checked
against a reference counter.

## Run

Grading runs it with Node.js 22, standard library only:

```
node main.ts
```

It reads the only file in `/input` and writes `/output/<id>.out`. For
local testing, explicit paths can be passed instead:

```
node main.ts path/to/input.in path/to/output.out
```

## License

MIT, see `LICENSE`.
