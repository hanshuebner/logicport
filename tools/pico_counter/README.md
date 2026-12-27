# Pico counter: known test signal for the LogicPort

Firmware for a Raspberry Pi Pico (RP2040) that outputs a free-running 10-bit
binary up-counter and its clock. Use it to check channel order, clock bits,
sample rate and acquisition data.

## Signal

- GP0-GP9: counter, GP0 is bit 0. 3.3 V levels; a threshold near 1.65 V fits.
- GP10: clock, 10 MHz, 50 % duty cycle.
- Data changes with the falling clock edge and is stable for 50 ns on either
  side of the rising edge. Sample on the rising edge.
- The counter starts at power-up, runs without gaps and wraps from 1023 to 0
  every 102.4 us.

Bit n toggles with a frequency of 5 MHz / 2^n: D0 5 MHz, D1 2.5 MHz, ...
D9 9.766 kHz.

## Wiring

LogicPort pin numbers come from the vendor's help file, page "Input connector
pin assignments". Wire colours are wire / contact.

| Pico board pin | GPIO | LogicPort pin | Channel | Wire |
|---|---|---|---|---|
| 1 | GP0 | 1 | D0 | black / white |
| 2 | GP1 | 2 | D1 | brown / white |
| 4 | GP2 | 3 | D2 | red / white |
| 5 | GP3 | 4 | D3 | orange / white |
| 6 | GP4 | 5 | D4 | yellow / white |
| 7 | GP5 | 6 | D5 | green / white |
| 9 | GP6 | 7 | D6 | blue / white |
| 10 | GP7 | 8 | D7 | violet / white |
| 11 | GP8 | 11 | D8 | black / blue |
| 12 | GP9 | 12 | D9 | brown / blue |
| 14 | GP10 | 20 | CLK1 | white / blue |
| 3, 8, 13 | GND | 9, 19 | Ground | gray / black |

This is the intended wiring. Ask the user whether it is connected before
drawing conclusions from missing signals. D10-D31 and CLK2 are unconnected.

## What a correct capture looks like

- State mode, CLK1 rising edge: D0-D9 increase by 1 (mod 1024) per sample.
- Timing mode at rate R: each value lasts R / 10 MHz samples, 20 at 200 MHz.
  Samples taken during a data transition can show a mix of the old and the new
  value.
- Any other step means lost samples, swapped channels or a wrong clock edge.
- Live state register (`docs/protocol.md`): D0-D9 and CLK1 show as both high
  and low when reads are at least 102.4 us apart.

## Self-check

The firmware samples its own pins once a second and prints a line on USB
serial (`/dev/cu.usbmodem*`, any baud rate):

    ok clock 10000 kHz, 682 edges, 0 count errors, 0 stability errors, toggling 0x7ff

`toggling` is a mask of the pins seen both high and low, GP10 is bit 10. The
check covers the levels at the RP2040; probe wires are outside of it.

    uv run --no-project --with pyserial python -c "
    import serial, glob
    print(serial.Serial(glob.glob('/dev/cu.usbmodem*')[0], timeout=3).readline())"

## Build and flash

Needs cmake, ninja, arm-none-eabi-gcc, and a picotool that matches the SDK
(SDK 2.3.0 works with picotool 2.3.1). From the top of the repository:

    export PICO_SDK_PATH=~/Development/privat/pico-sdk
    cmake -G Ninja -S tools/pico_counter -B build && ninja -C build
    picotool load -f -v -x build/counter.uf2

`-f` reboots the running firmware into the bootloader over USB. For a Pico with
other firmware, hold BOOTSEL while plugging it in.

`-DCOUNTER_DIV=n` sets the clock to 60 MHz / n for whole n, default 6. The
frequencies and times above scale with it.
