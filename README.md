# LogicPort

A logic analyzer in the browser for the Intronix LogicPort LA1034, and a sigrok
driver for it.

![A capture with decoded SPI, I2C and serial data](docs/analyzer.png)

The LogicPort samples 34 channels at up to 500 MHz. Its software from Intronix runs
on Windows. This project makes it usable elsewhere:

- **A web page** talks to the LogicPort over WebUSB, with nothing to install.
- **A local server** does the USB access for browsers without WebUSB, or on the machine
  that the LogicPort is connected to.
- **A command** captures and checks signals for automated tests.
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

From then on the page connects by itself. Browsers without WebUSB, such as Firefox and
Safari, can use the [local server](#usb-access-through-the-server).

The operating system has to give access to the device, for the page as well as for the
server and the command:

| System | Needs |
|---|---|
| macOS | nothing |
| Linux | access to the device by a udev rule: `SUBSYSTEM=="usb", ATTR{idVendor}=="0403", ATTR{idProduct}=="dc48", TAG+="uaccess"` in `/etc/udev/rules.d/70-logicport.rules` |
| Windows | the WinUSB driver for the device, in place of the vendor's; [Zadig](https://zadig.akeo.ie) installs it |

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

The wheel zooms at the pointer, dragging scrolls. **Pinout** in the top bar, or
the key H, shows the input connector with the wire colours and signal names. **Help** lists all keys. The session
is kept in the browser.

The memory holds up to 2048 changes of the enabled channels, or 2048 samples at 500 MHz.
Rows that are not displayed are not recorded, so removing rows makes captures longer.

## Installing the command

The `logicport` command contains the local server and the command line. It needs
[Node.js](https://nodejs.org) 22 or later:

    npm install -g git+https://code.netzhansa.com/hanshuebner/logicport.git
    logicport firmware logicport_2371.exe      # once, with the vendor's installer
    logicport status                           # tells whether the LogicPort responds

It reaches the LogicPort through the npm package `usb`, which comes with compiled
libraries for macOS, Linux and Windows. The firmware is stored for the user who runs the
command, separately from the one in the browser.

## USB access through the server

    logicport serve

This opens the graphical analyzer at <http://localhost:1034/>. The server talks to the
LogicPort, and the browser only displays, so any current browser will do.

| Option | |
|---|---|
| `--port 1034` | another port |
| `--no-browser` | does not open a browser window |
| `--save-dir DIR` | the folder for stored acquisitions, by default `LogicPort` in the home directory |
| `--serial NUMBER` | selects one of several LogicPorts |
| `--demo` | simulated signals |

The server uses the LogicPort while a browser window is open, and frees it three seconds
after the last one is closed. All windows show the same acquisitions.

**LogicPort on another machine:** the server accepts connections from its own machine
only. An SSH tunnel makes it available elsewhere; the port has to be the same on both sides:

    ssh -t -L 1034:localhost:1034 HOST logicport serve --no-browser

Then open <http://localhost:1034/>; Ctrl-C ends the server and the tunnel. The command and
the firmware have to be installed on the other machine, and acquisitions are stored there. On Linux, the udev rule above gives access to the user
at the screen. For a login over SSH, replace `TAG+="uaccess"` by
`GROUP="plugdev", MODE="0660"` and add the user to that group.

## Command line

The command captures, decodes and checks signals from scripts, test benches and coding
agents:

    logicport status -n CS=D13,SCK=D14
    logicport check -n CS=D13,SCK=D14,MOSI=D15 -t CS=fall --run "./reset-board" \
        -d flash=spi:clock=SCK,data=MOSI,enable=CS \
        -e "flash: ^ 9F" -e "frequency(SCK)=7M..9M" -o boot.json

The result is JSON, with an exit code for each kind of outcome. `boot.json` opens in the
graphical analyzer. [docs/command.md](docs/command.md) has the details, and
`logicport --help` the options.

## More

- [Command line](docs/command.md)
- [sigrok driver and PulseView](docs/sigrok.md)
- [Protocol](docs/protocol.md)
- [Development](docs/development.md): layout, tests, tools, USB captures, test signal

## Contributing

Pull requests are welcome at
[github.com/hanshuebner/logicport](https://github.com/hanshuebner/logicport), a mirror of
[code.netzhansa.com/hanshuebner/logicport](https://code.netzhansa.com/hanshuebner/logicport).
What is merged there appears in both places.
[docs/development.md](docs/development.md) describes the layout and the tests.

## Credits and license

The work started from the USB logs on the
[sigrok wiki](https://sigrok.org/wiki/Intronix_Logicport_LA1034). This project is not
affiliated with Intronix.

This repository is under the [MIT license](LICENSE), with two exceptions:

- The sigrok driver in `sigrok/` is under the GNU GPL, version 3 or later, like libsigrok.
- `tools/pico_counter/pico_sdk_import.cmake` comes from the Raspberry Pi Pico SDK and is
  under its BSD 3-clause license.

The firmware belongs to Intronix and is not part of this repository.
