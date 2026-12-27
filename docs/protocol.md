# LogicPort LA1034 USB protocol

Sources: the logs on the [sigrok wiki](https://sigrok.org/wiki/Intronix_Logicport_LA1034)
and tests on a LogicPort with bcdDevice 0400. Each statement is marked
**tested** (seen on the hardware here), **vendor** (seen in the calls of the
vendor software, version 2.17 build 2371, and matched to its display),
**log** (read from the wiki logs) or **guess**.

## Hardware

FT245BL (`0403:dc48`, bulk IN 0x81, bulk OUT 0x02, full speed), Altera Cyclone
EP1C4F324C6. The FPGA loses its configuration at power-off.

## FPGA configuration

Cyclone passive serial, bit-banged with FT245BL bit mode 1, output mask 0x07.
**tested**

| Bit | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| Signal | DATA0 | DCLK | nCONFIG | nSTATUS | CONF_DONE |

1. Write `00`; pins read `e0`.
2. Write `04`; pins read `ec`.
3. Send each bit as two bytes, DCLK low then high.
4. Pins read `ff` when configured. Return to bit mode 0.

A configured FPGA answers `f8` in step 1 and keeps its configuration. To load
another image, first write `00` to register 0000 of bank 0010; step 1 then
reads `e0`.

### LogicPort.ccf

One text line of nine numbers (meaning open), then eight images as ready-made
bit-bang bytes. In each image the first two blocks of 2048 clocks are swapped.
In the right order every image starts with 16 x `ff`, `6a`, has its length
minus 16 as a 32-bit value at byte 21, and expands to 924240 bits.

Image 7 (529192 clocks) serves 200 MHz and below, with compression; image 6
(515616 clocks) serves 500 MHz. **tested** Images 1, 5 and 0 sample with an
external clock; they differ in the sample point: the vendor software loads 1 or
0 when it is moved by a clock delay setting, and 5 otherwise. **vendor** The
purpose of images 2-4 is open.

The FPGA records its first sample about 350 ms after the upload. **tested**

## Register protocol

Runs in FIFO mode. To start, send 20000 zero bytes, then `01`. **tested**

| Request | Reply |
|---|---|
| `c3 bank16 00 00` select bank | `c3 seq16` |
| `c1 addr16 len16 data...` write | `c1 seq16` |
| `c2 addr16 len16` read | `c2 seq16 data...` |

`bank`, `addr` and `len` are little endian, `len` is the byte count minus one.
`seq` is big endian and counts all replies. Each 64-byte USB packet from the
device starts with two FTDI status bytes.

## Registers

34-bit channel masks are five bytes, little endian: D0-D31, CLK1 (bit 32),
CLK2 (bit 33).

| Bank | Register | Meaning |
|---|---|---|
| 0010 | read 0000 | acquisition status, below. **vendor** |
| 0010 | write 0002 | `01` applies register 0003, and re-arms after a readout. **vendor** |
| 0010 | write 0003 | `01` run, `00` stop. **vendor** |
| 0010 | read 0001 [9] | line status, below. **tested** |
| 0010 | write 0004 [2], 0006 [2] | slots before and after the trigger. They add up to 2048 with image 7 and to 1026 with image 6; the vendor software writes 0408/03f8 and 0212/01f0 for 50%. **tested** |
| 0010 | write 0008 [2] | logic threshold, below. **vendor** |
| 0010 | read 000f | the loaded image plus `10`: `17` for image 7. **tested** |
| 0010 | write 000a | `01` ends filling the memory before the trigger. **tested** |
| 0010 | write 000b | `01` ends filling after the trigger. **tested** |
| 0010 | write 000c | `01` triggers now. **tested** |
| 0010 | write 000d | combination of trigger levels, below. **tested** |
| 0010 | read 000a [2] | 2048 minus the slots written since the start, modulo 4096. **tested** |
| 0020 | | trigger level A, below |
| 0040 | | trigger level B, same layout. **tested** |
| 0100 | read 0000 [2] | slots after the trigger. **vendor** |
| 0100 | write 0000 | sample clock, below. **tested** |
| 0100 | write 0002 | `01` with compression, `00` without. **tested** |
| 0100 | write 0003 [5] | enabled channels. **vendor** |
| 0100 | write 0008 [5] | inverted channels. **tested** |
| 0200 | read 0000 [2] | write pointer. **vendor** |
| 0200 | read 1000-9000 + slot | sample memory, below. **vendor** |
| 2000 | write 0000, 0001 | sample rate and divider, below. **tested** |
| 4000 | write 0000 | channel for the frequency counter. **vendor** |
| 4000 | read 0001 [4] | frequency / 10 Hz of the channel selected before the last write. **vendor** |

Sample rate codes:

| Code | 00 | 01 | 11 | 21 | 31 | 41 | 51 | 61 |
|---|---|---|---|---|---|---|---|---|
| Rate | 500 MHz (image 6) | 200 MHz | 100 MHz | 10 MHz | 1 MHz | 100 kHz | 10 kHz | 1 kHz |

Register 2000:0001 divides the rate: `00` by 1, `11` by 2, `44` by 5. That gives
all rates in 1-2-5 steps; 50 MHz is `11` divided by 2. Measured with a counter
output of 102.4 us period from 200 MHz to 20 kHz.

Acquisition status, register 0010:0000:

| Bit | 0 | 4 | 5 |
|---|---|---|---|
| Set when | memory complete | memory before the trigger filled | triggered |

With compression, inputs that do not change hardly fill the memory. Registers
000a, 000c and 000b end each phase early. The slots written since the start
then tell which part of the memory is new. **tested**

### Sample clock

Register 0100:0000. **vendor**, CLK1 and its edges **tested**

| Bit | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| | falling edge | clock is CLK2 | clock is CLK1 | qualifier active low | qualifier off |

`14` serves the internal rates. The qualifier is the other clock input. With an
external clock bank 2000 stays as it is.

### Trigger levels

Offsets in bank 0020 for level A and 0040 for level B. **tested** unless marked

| Register | Meaning |
|---|---|
| 0000 [5], 0005 [5] | pattern mask and value |
| 001a [5] | mask of the channels which form a number |
| 001f [5], 0024 [5] | lower and upper limit of the number, both included |
| 0029 [5], 002e [5] | rising and falling edges; any of them counts |
| 0014 | terms: bit 0 pattern true, 1 pattern false, 2 number at or above the lower limit, 3 at or below the upper limit, 4 outside of the limits |
| 0016 | `00` terms are true, `01` become true, `02` become false, `03` edge while the terms are true |
| 0017 | `00` immediate, `01` count, `02` longer than a duration, `03` duration within limits |
| 000a [4] | count minus 1, or upper duration limit in samples |
| 000e [4] | lower duration limit in samples |
| 0018 | `01`: the count starts again when the terms become false |
| 0019 | `01`: the level needs its terms to be false first. **vendor** |
| 0012 | `01` when a number is used. **vendor** |

Combination, register 0010:000d:

| Value | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| | immediate | A | B | A or B | A and B | A then B |

### Line status

Nine bytes covering the time since the last read. Bytes 1-4: D0-D31 was high.
Bytes 5-8: D0-D31 was low. Byte 9, clocks:

| Bit | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| | CLK1 low | CLK2 low | CLK1 high | CLK2 high | CLK1 high | CLK2 high |

The clock bits follow the wiki.

### Threshold

The value is 482 + 70 per volt, seen at -6, 0, 1.4, 1.5 and +6 V. **vendor** A
change takes up to 250 ms to settle. **tested**

### Acquisition

1. Write rate, channels, trigger, threshold and buffer split.
2. Bank 0010: write 0003 = `01`, 0002 = `01`.
3. Poll 0010:0000 until bit 0 is set.
4. Read the write pointer, then the planes starting one slot after it. The
   memory wraps around, so one read returns all slots in time order.
5. Bank 0010: write 0002 = `01` to acquire again, or 0003 = `00` and 0002 =
   `01` to stop.

### Sample memory

An address is plane (bits 12-15) plus slot. Each read returns one byte per slot.

| Plane | 1 | 2 | 3 | 4 | 9 |
|---|---|---|---|---|---|
| | D0-D7 | D8-D15 | D16-D23 | D24-D31 | flags |

**Compressed (image 7).** 2048 slots. Flags: bit 0 after the trigger,
bit 1 CLK1, bit 2 CLK2, bit 3 repeat. In a repeat slot planes 1-4 hold a
32-bit count n, and the previous sample lasts n + 1 more samples. The
oldest slot is the one after the write pointer. If it is a repeat, its sample
is gone, and the software skips it and reads 2047 slots.

Checked against the vendor software's own decoding of the same acquisition: all
2047 slots agree on the enabled data lines and on every count.

With image 7 and with an external clock the trigger is 7 samples before the first
sample with flag bit 0. With image 6 it is 23 to 25
samples before. Several edges set in 0029 and 002e trigger on any of them.

**500 MHz (image 6).** 1024 slots of two samples, uncompressed. Planes 1-4 with the low
half of plane 9 come first, then planes 5-8 with the high half of plane 9. The
flag bits are the same, without repeat.

Checked with a counter clocked at 10 MHz: all 40 clock periods are 50 samples
long and the counter advances by one in each.

## Open

- Which of the images 0 and 1 samples before the clock edge, and which after it
- Register 4000:0005
- Images 2-4 and the nine header numbers
