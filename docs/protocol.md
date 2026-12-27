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

## Registers

34-bit channel masks are five bytes, little endian: D0-D31, CLK1 (bit 32),
CLK2 (bit 33).

| Bank | Register | Meaning |
|---|---|---|
| 0010 | read 0000 | acquisition status, below. **vendor** |
| 0010 | write 0002 | `01` applies register 0003, and re-arms after a readout. **vendor** |
| 0010 | write 0003 | `01` run, `00` stop. **vendor** |
| 0010 | read 0001 [9] | line status, below. **tested** |
| 0010 | write 0004 [2], 0006 [2] | slots before and after the trigger: 0408/03f8 compressed, 0212/01f0 at 500 MHz, both for 50%. **vendor**, split of the two is a **guess** |
| 0010 | write 0008 [2] | logic threshold, below. **vendor** |
| 0010 | read 000f | ident, `17`. **tested** |
| 0020 | write 0000 [5] | trigger A pattern mask. **vendor** |
| 0020 | write 0005 [5] | trigger A pattern value. **vendor** |
| 0020 | write 0029 [5] | trigger A rising edges. **vendor** |
| 0020 | write 002e [5] | trigger A falling edges. **vendor** |
| 0020 | write 0014 | `01` when a pattern is set. **vendor** |
| 0040 | same layout | trigger B. **guess** |
| 0100 | read 0000 [2] | slots after the trigger. **vendor** |
| 0100 | write 0003 [5] | enabled channels. **vendor** |
| 0200 | read 0000 [2] | write pointer. **vendor** |
| 0200 | read 1000-9000 + slot | sample memory, below. **vendor** |
| 2000 | write 0000 | sample rate: `00` 500 MHz, `11` 100 MHz. **vendor** `21` start-up value, `61` 1 kHz, `51` 500 us. **log** |
| 4000 | write 0000 | channel for the frequency counter. **vendor** |
| 4000 | read 0001 [4] | frequency / 10 Hz of the channel selected before the last write. **vendor** |

Acquisition status: `52` while waiting, `71` or `73` when data is ready.

### Line status

Nine bytes covering the time since the last read. Bytes 1-4: D0-D31 was high.
Bytes 5-8: D0-D31 was low. Byte 9, clocks:

| Bit | 0 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|---|
| | CLK1 low | CLK2 low | CLK1 high | CLK2 high | CLK1 high | CLK2 high |

The clock bits follow the wiki.

### Threshold

A larger value is a higher threshold: 580 (0x244) is 1.40 V, 587 (0x24b) is
1.50 V. That is about 70 per volt, with a zero point near 482; two values this
close leave both figures rough.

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

**Compressed (seen at 100 MHz).** 2048 slots. Flags: bit 0 after the trigger,
bit 1 CLK1, bit 2 CLK2, bit 3 repeat. In a repeat slot planes 1-4 hold a
32-bit count n, and the previous sample lasts n + 1 more samples. When the
flags of the slot at the write pointer have bit 3 set, the oldest slot is that
repeat and the software reads 2047 slots.

Checked against the vendor software's own decoding of the same acquisition: all
2047 slots agree on the enabled data lines and on every count.

**500 MHz.** 1024 slots of two samples, uncompressed. Planes 1-4 with the low
half of plane 9 come first, then planes 5-8 with the high half of plane 9. The
flag bits are the same, without repeat.

Checked with a counter clocked at 10 MHz: all 40 clock periods are 50 samples
long and the counter advances by one in each.

## Open

- Other sample rates, external clock (state) mode
- Trigger B, combinations, counters, duration and bus values
- Exact trigger position: the vendor software places it 7 samples before the
  first slot with flag bit 0 (one acquisition, 100 MHz)
- Registers 0010:000a, 0010:000c, 0010:000d, 0020:0016, 0020:0017, 4000:0005
- Images 0-6 and the nine header numbers
