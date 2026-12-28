# The logicport command

    logicport firmware INSTALLER    take the firmware out of the vendor's installer
    logicport status                state and frequency of the lines
    logicport capture               capture and decode
    logicport check                 capture, decode and compare with what is expected
    logicport serve                 the graphical analyzer

`logicport --help` lists all options. `--demo` works with simulated signals and no device.

## In a hardware test

1. `logicport status` tells whether the lines are connected and alive.
2. `logicport check` with `--run COMMAND` arms the analyzer, and then runs the command that
   makes the board act. The capture contains what happened from the trigger on.
3. The exit code tells the outcome, and the JSON on stdout the reason.

A test which starts the board by itself leaves `--run` out and waits for the line
`{"event":"armed"}` on stderr.

| Exit code | `result` | Meaning |
|---|---|---|
| 0 | `pass`, `captured`, `ok` | all expectations hold |
| 1 | `fail` | at least one does not; `expected` has what came in its place |
| 2 | `usage` | the options are wrong |
| 3 | `no-trigger` | the trigger did not occur; `lines` tells what the lines did meanwhile |
| 4 | `busy` | another program or browser window uses the LogicPort |
| 5 | `missing` | no LogicPort is connected |
| 6 | `firmware` | the firmware has not been loaded |
| 7 | `device` | USB or the LogicPort failed |
| 8 | `command-failed` | the command of `--run` ended with an error |

The frequencies of `status` come from a counter in the LogicPort, which also counts glitches
of a few nanoseconds that a capture can miss. If a slow line shows a higher frequency than
`frequency(...)` in a capture, or one that changes with `--threshold`, look at the ground wires.

`warnings` lists signs of trouble with the signals: glitches on a clock, or a sample rate
that is too low. They leave the result as it is.

## Triggers

| `-t` | Triggers when |
|---|---|
| `CS=fall`, `CS=rise`, `CS=edge` | the line changes; on several lines, any of them |
| `DATA=0x1F` | the lines get this value |
| `WR=rise,DATA=0x1F` | the line changes while the others have the value |
| `RESET=0 for >10ms` | the value lasts this long; also `<1ms` and `5us..10us` |

`--then` adds a second condition, which has to follow the first. Numbers are decimal, `0x1F`,
`1Fh` or `101b`.

## Decoders

`-d NAME=TYPE:setting=value,...`

| Type | Signals | Common settings |
|---|---|---|
| `spi` | `clock`, `data`, `enable` | `bits=8`, `mode=0` to `3`, `order=LSB`, `enableActive=Active high` |
| `i2c` | `sda`, `scl` | |
| `uart` | `data` | `baud=9600`, `parity=Even`, `bits=8`, `stop=1`, `format=Hex` |
| `can` | `data` | `baud=125000` |
| `onewire` | `data` | `rate=Overdrive` |
| `parallel` | `wires=D0-D7`, `clock`, `enable` | `words=1` |
| `smartcard` | `data` | `baud` |

Values are printed in hexadecimal unless there is a `format=Decimal`, `Binary`, `ASCII` or `Signed`.
Without `enable`, `spi` finds the start of the data by a pause of the clock (`breakTime=10us`),
and `parallel` starts at the trigger. A wrong setting makes the command list the right ones.

## Expectations

`-e "NAME: VALUES"` holds if the decoded values occur in a row, anywhere after the trigger.

| Value | Matches |
|---|---|
| `9F`, `W:50h`, `A` | the text of the decoder, as printed under `decoded`; the `h` of hexadecimal values can be left out |
| `0x9F`, `10011111b` | the number |
| `"OK\r\n"` | these characters |
| `*` | any one value |
| `...` | any number of values |
| `^` at the start | the row starts with the first value after the trigger |

`-e "MEASUREMENT(SIGNAL)=RANGE"` measures a line after the trigger. A range is `9M..10M`,
`<5us`, `>3` or a single value.

| Measurement | |
|---|---|
| `frequency`, `duty` | mean over the capture; duty from 0 to 1 |
| `rises`, `falls` | number of edges |
| `high`, `low`, `shortest` | the shortest high, low or any pulse |
| `first` | time from the trigger to the first edge |

## What fits into a capture

The memory holds up to 2048 changes of the recorded lines. Only lines that are used in an
option are recorded, so a fast line that is not needed is best left out. `--before` is the
share of the memory for the time before the trigger, and `--after` ends the capture when
little happens.
