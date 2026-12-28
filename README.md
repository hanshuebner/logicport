# LogicPort

A logic analyzer in the browser for the Intronix LogicPort LA1034, and a sigrok
driver for it.

![A capture with decoded SPI, I2C and serial data](docs/analyzer.png)

The LogicPort samples 34 channels at up to 500 MHz. Its software from Intronix runs
on Windows. This project makes it usable elsewhere:

- **A web page** talks to the LogicPort over WebUSB, with nothing to install.
- **A driver for libsigrok** makes it available to sigrok-cli and PulseView.
- **The protocol** is [documented](docs/protocol.md): FPGA configuration, registers,
  triggers and sample format.

## Try it

**<https://netzhansa.com/logicport/>** runs in Chrome, Edge and other browsers based
on Chromium. [With simulated signals](https://netzhansa.com/logicport/?demo) it needs
neither hardware nor WebUSB.

From a checkout:

    python3 -m http.server -d web/static 8000     # then open http://localhost:8000

## Connecting a LogicPort

1. Close other programs that use it.
2. Click **Connect the LogicPort…** at the top right and choose the device.
3. Select the firmware. The LogicPort has no firmware of its own and needs that of the
   vendor, which is part of the [LogicPort installer](http://www.pctestinstruments.com/downloads.htm).
   Download it and choose the file; the page takes the firmware out of it, on your
   computer, and keeps it in the browser.

From then on the page connects by itself.

| System | Needs |
|---|---|
| macOS | nothing |
| Linux | write access to the USB device `0403:dc48`, by a udev rule |
| Windows | the WinUSB driver for the device, in place of the vendor's |

It has been tested with Chrome on macOS.

## Features

- Sampling at 1 kHz to 500 MHz, or with CLK1 or CLK2 as external clock and a qualifier;
  compression, inverted inputs, time limits; single, recurring and immediate acquisition
- Two trigger levels with edges, pattern, value range, duration and count, in all
  combinations. A click in the Pattern and Edge columns sets the simple ones.
- Waveforms, buses and analog display, a state list, six cursors that snap to
  transitions and track each other, four measurements, a hardware frequency counter
  and the status of each line
- Interpreters for I2C, SPI, parallel, asynchronous serial, CAN, 1-Wire and smart cards
- Opens the vendor software's `.lpf` projects with their data. Saves projects as JSON,
  exports CSV, sigrok sessions and pictures, and can store every acquisition.

The wheel zooms at the pointer, dragging scrolls. **Help** lists all keys. The session
is kept in the browser.

The memory holds up to 2048 changes of the enabled channels, or 2048 samples at 500 MHz.
Rows that are not displayed are not recorded, so removing rows makes captures longer.

## Local server

A local server connects browsers without WebUSB, such as Firefox and Safari:

    tools/extract_firmware.py INSTALLER    # once; needs 7z
    web/server.py                          # opens http://localhost:1034
    web/server.py --demo                   # simulated signals

It needs [uv](https://docs.astral.sh/uv/) and libusb, and listens on this machine only.
It holds the LogicPort while a browser window is open and frees it three seconds after
the last one closes. The menu at the top right switches between the server, WebUSB and
the demo signals.

## More

- [sigrok driver and PulseView](docs/sigrok.md)
- [Protocol](docs/protocol.md)
- [Development](docs/development.md): layout, tests, tools, USB captures, test signal

## Credits and license

The work started from the USB logs on the
[sigrok wiki](https://sigrok.org/wiki/Intronix_Logicport_LA1034). This project is not
affiliated with Intronix.

This repository is under the [MIT license](LICENSE), with two exceptions:

- The sigrok driver in `sigrok/` is under the GNU GPL, version 3 or later, like libsigrok.
- `tools/pico_counter/pico_sdk_import.cmake` comes from the Raspberry Pi Pico SDK and is
  under its BSD 3-clause license.

The firmware belongs to Intronix and is not part of this repository.
