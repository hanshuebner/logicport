# LogicPort LA1034 USB protocol

Sources: the logs on the [sigrok wiki](https://sigrok.org/wiki/Intronix_Logicport_LA1034)
and tests on a LogicPort with bcdDevice 0400. Each statement is marked
**tested** (seen on the hardware here), **log** (read from the wiki logs) or
**guess**.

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

A configured FPGA answers `f8` in step 1 and keeps its configuration. How to
load another image without a power cycle is open.

### LogicPort.ccf

One text line of nine numbers (meaning open), then eight images as ready-made
bit-bang bytes. In each image the first two blocks of 2048 clocks are swapped.
In the right order every image starts with 16 x `ff`, `6a`, has its length
minus 16 as a 32-bit value at byte 21, and expands to 924240 bits.

Image 7 (529192 clocks) is the one in the wiki's cold-start log and the one
**tested**. The purpose of the others is open.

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

## Banks

| Bank | Register | Meaning |
|---|---|---|
| 0010 | read 0001 [9] | line status, below. **tested** |
| 0010 | read 000f | ident, `17`. **tested** |
| 0010 | write 0008 [2] | logic threshold, below. **tested** |
| 0010 | write 0004 [2], 0006 [2] | pre-trigger buffer size. **log** |
| 0020, 0040 | writes | trigger conditions A and B. **guess** |
| 0100 | read 0000 [2] | sample count. **guess** |
| 0200 | read 0000 [2], 000a [2] | sample memory pointers. **guess** |
| 0200 | read 1000, 2000, 3000, 4000, 9000 + offset | sample memory planes. **log** |
| 2000 | write 0000 | sample rate: `21` at start-up, `61` 1 kHz, `51` 500 us. **log** |
| 4000 | read 0000 | acquisition status. **log** |
| 4000 | write 0000, read 0001 [4] | channel to measure, its frequency count. **log** |

### Line status

Nine bytes covering the time since the last read. Bytes 1-4: D0-D31 was high.
Bytes 5-8: D0-D31 was low. Byte 9, clocks:

| Bit | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| | CLK1 low | CLK2 low | CLK1 high | CLK2 high | CLK1 high | CLK2 high |

The assignment of bits to channel numbers and of the clock bits to CLK1 and
CLK2 follows the wiki and still needs a check with a signal on single probes.

### Threshold

A larger value is a higher threshold. With the inputs idle all lines flip
between 0x22c and 0x244, so 0 V is near 0x240 (576). Start-up value: 0x2ae
(686). Volts per step are open.

### Sample memory

Planes hold 9 bits per slot, read as the low byte and then bit 8. Four planes
give 36 bits per slot, 34 of them channels. **guess**

## Open

- Starting an acquisition, and triggers
- Slot format and compression
- Sample rate codes
- Images 0-6 and the nine header numbers
