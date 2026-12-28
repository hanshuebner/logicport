# Development

## Layout

| Path | Content |
|---|---|
| `web/static` | the logic analyzer: a page without a build step or dependencies |
| `web/server.py`, `web/analyzer.py`, `web/demo.py` | the optional local server |
| `web/test` | tests |
| `sigrok` | the driver, as a patch for libsigrok |
| `tools` | firmware extraction, a command line tool for the device, USB capture tools |
| `docs/protocol.md` | the USB protocol, the registers and the sample format |

In `web/static`, `logicport.js` holds the USB, FPGA and register layers, `analyzer.js`
the acquisition settings, and `device.js` the worker that owns the device. The worker
and `server.py` speak the same messages to the page.

## Tests

    node web/test/model.mjs                   # capture model, measurements, trigger settings
    web/test/demo.py                          # the static page with demo signals, in Chrome
    web/test/browser.py                       # the interface, through the server with demo signals
    node web/test/port.mjs INSTALLER firmware # WebUSB code against the Python code
    node web/test/vendor.mjs DIR              # interpreters against vendor exports

With a LogicPort on the test signal below, D0-D9 and CLK1, and D25 quiet:

    web/test/usb.py SERIAL INSTALLER          # over WebUSB in Chrome
    web/test/hardware.py                      # through the server

`vendor.mjs` takes projects `ex_N.lpf` and the vendor software's exports of them,
`ex_N.csv`, in the format of the waveform window.

## Tools

Need `uv`, `7z` and libusb.

    tools/extract_firmware.py logicport_2371.exe    # writes firmware/image*.bin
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
