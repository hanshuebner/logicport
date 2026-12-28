# Development

## Layout

| Path | Content |
|---|---|
| `web/static` | the logic analyzer: a page without a build step or dependencies |
| `cli` | the `logicport` command and its local server |
| `test` | tests |
| `sigrok` | the driver, as a patch for libsigrok |
| `tools` | firmware extraction, a command line tool for the device, USB capture tools |
| `docs/protocol.md` | the USB protocol, the registers and the sample format |

In `web/static`, `logicport.js` holds the USB, FPGA and register layers, `analyzer.js`
the acquisition settings, and `session.js` the loop that owns the device: in a worker of
the page (`device.js`), or in the local server (`cli/serve.js`). The command uses the same
modules in Node, where the package `usb` has the interface of WebUSB.

## Tests

    npm install
    node test/model.mjs                       # capture model, measurements, trigger settings
    node test/cli.mjs                         # the command, with demo signals
    node test/formats.mjs INSTALLER firmware  # firmware extraction, trigger registers, sigrok files
    test/demo.py                              # the static page with demo signals, in Chrome
    test/browser.py                           # the interface, through the server with demo signals
    node test/vendor.mjs DIR                  # interpreters against vendor exports

With a LogicPort on the test signal below, D0-D9 and CLK1, and D25 quiet:

    node test/hardware.mjs                    # the command and the server
    test/usb.py SERIAL INSTALLER              # over WebUSB in Chrome

`vendor.mjs` takes projects `ex_N.lpf` and the vendor software's exports of them,
`ex_N.csv`, in the format of the waveform window.

## Tools

For work on the protocol; they need `uv` and libusb. They and the sigrok driver take the
firmware from the folder `firmware`:

    LOGICPORT_FIRMWARE=firmware cli/logicport.js firmware logicport_2371.exe

    tools/logicport.py probe                        # descriptors, EEPROM, pins
    tools/logicport.py capture --rate 100M --rise CLK1 -o test.sr
    tools/logicport.py load firmware/image7.bin     # load an image by hand
    tools/logicport.py scan                         # initialise, dump registers
    tools/logicport.py threshold                    # sweep the logic threshold

The installer comes from [pctestinstruments.com](http://www.pctestinstruments.com/downloads.htm).

## USB captures

With the LogicPort plugged in through a Total Phase Beagle USB 480 and Data
Center installed:

    tools/beagle_capture.py captures/scan tools/logicport.py scan
    tools/beagle_capture.py captures/vendor         # until Enter is pressed
    tools/beagle_decode.py captures/scan.csv firmware

`tools/wiki_decode.py` decodes the logs in the wikitext of the sigrok page.

## Test signal

`tools/pico_counter` turns a Raspberry Pi Pico into a signal source: a 10-bit
binary counter on GP0-GP9 (GP0 is the lowest bit) and its clock on GP10, at
10 MHz. Data changes with the falling clock edge. `-DCOUNTER_DIV=n` sets the
clock to 60 MHz / n, with 6 as the default. The firmware reads its pins back and prints the result on the
USB serial port once a second.

    export PICO_SDK_PATH=...
    cmake -G Ninja -S tools/pico_counter -B build && ninja -C build
    picotool load -f -v -x build/counter.uf2

## Vendor software on a Mac

LogicPort runs in a 32-bit CrossOver bottle. `tools/ftd2xx` replaces FTDI's
library and forwards every call to `ftd2xx_bridge.py`, which drives the device
and logs the calls:

    tools/ftd2xx/build.sh ".../drive_c/Program Files/LogicPort"   # needs mingw-w64
    tools/ftd2xx_bridge.py captures/session.log                   # start before LogicPort
    tools/bridge_decode.py captures/session.log
