# logicport

A sigrok driver and a web application for the Intronix LogicPort LA1034 logic
analyzer.

State: the libsigrok driver `intronix-logicport` captures at 1 kHz to
500 MHz or with an external clock, and triggers on edges and patterns in one or
two stages. The
protocol is in [docs/protocol.md](docs/protocol.md).

## Logic analyzer in the browser

The page in `web/static` reaches the LogicPort in two ways.

**From the browser itself**, over WebUSB, in Chrome, Edge and other browsers based on
Chromium. `web/static` can be served by any web server over https, or on localhost:

    python3 -m http.server -d web/static 8000

The button at the top right lets the browser choose the LogicPort, and asks for the
firmware: select the LogicPort installer, and the page takes the images out of it
and keeps them in the browser. macOS needs no driver. Linux needs write access to
the device (udev), Windows the WinUSB driver.

**Through a local server**, in any browser:

    web/server.py            # opens http://localhost:1034
    web/server.py --demo     # simulated signals, no device

It needs `uv` and the images in `firmware/` (see Tools). The server listens on this
machine only. It holds the LogicPort while a browser window is open and frees it
three seconds after the last one closes, so that sigrok can use it. The menu at the
top right switches such a page to WebUSB and back.

- Sampling at 1 kHz to 500 MHz or with CLK1 or CLK2 and a qualifier, compression,
  inverted inputs, time limits; single, recurring and immediate acquisition
- Two trigger levels with edges, pattern, value range, duration and count, in all
  combinations. A click in the Pattern and Edge columns sets the simple ones.
- Waveforms, buses and analog display, a state list, six cursors that snap to
  transitions and track each other, four measurements, the hardware frequency
  counter and the status of each line
- Interpreters for I2C, SPI, parallel, asynchronous serial, CAN, 1-Wire and smart cards
- Opens the vendor software's `.lpf` projects with their data. Saves projects as
  JSON, exports CSV, sigrok sessions and pictures, and can store every acquisition.

The wheel zooms at the pointer, dragging scrolls. Help lists all keys. The session
is kept in the browser.

    node web/test/model.mjs                   # capture model, measurements, trigger settings
    web/test/browser.py                       # the interface, with demo signals
    web/test/hardware.py                      # with the test signal below on D0-D9 and CLK1
    web/test/usb.py SERIAL INSTALLER          # the same signal, over WebUSB in Chrome
    node web/test/port.mjs INSTALLER firmware # WebUSB code against the Python code
    node web/test/vendor.mjs DIR              # interpreters against vendor exports

`vendor.mjs` takes projects `ex_N.lpf` and the vendor software's exports of them,
`ex_N.csv`, in the format of the waveform window.

## sigrok driver

`sigrok/intronix-logicport.patch` applies to libsigrok 0bc24877. It is
developed in a clone next to this repository, `../libsigrok`:

    git am ../logicport/sigrok/intronix-logicport.patch
    ./autogen.sh && mkdir build && cd build
    ../configure --disable-bindings --prefix=$PWD/../inst && make install

The driver looks for three FPGA images, here in `firmware/sigrok`:

    cp firmware/image7.bin firmware/sigrok/intronix-logicport-200mhz.fw
    cp firmware/image6.bin firmware/sigrok/intronix-logicport-500mhz.fw
    cp firmware/image5.bin firmware/sigrok/intronix-logicport-state.fw

`tools/sigrok-cli` runs Homebrew's sigrok-cli with that library and firmware:

    tools/sigrok-cli -d intronix-logicport --show
    tools/sigrok-cli -d intronix-logicport -c samplerate=100m -t CLK1=r --samples 5000 -o test.sr

    tools/sigrok-cli -d intronix-logicport -c external_clock=on:clock_edge=rising -t D9=r --samples 2000 -o test.sr
    tools/sigrok-cli -d intronix-logicport -c samplerate=1m -t D9=fr --samples 5000 -o test.sr

`D9=fr` waits for a falling, then a rising edge. A session holds as many samples as the memory gives; compression decides how
many. With fewer channels enabled (`-C D0,D1`) captures get longer.

### PulseView

`tools/pulseview` starts a PulseView that is built against the same library, from
`../pulseview/build`. It needs libsigrokdecode from git, installed into
`../libsigrok/inst`, and libsigrok's C++ bindings.

    export PKG_CONFIG_PATH=$PWD/../libsigrok/inst/lib/pkgconfig:$(brew --prefix glibmm@2.66)/lib/pkgconfig
    cmake -S ../pulseview -B ../pulseview/build -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
        -DWrapOpenGL_AGL=$(xcrun --show-sdk-path)/System/Library/Frameworks/OpenGL.framework
    make -C ../pulseview/build

## Tools

Need `uv`, `7z` and libusb.

    tools/extract_firmware.py logicport_2371.exe    # writes firmware/image*.bin
    tools/logicport.py probe                        # descriptors, EEPROM, pins
    tools/logicport.py capture --rate 100M --rise CLK1 -o test.sr
    tools/logicport.py load firmware/image7.bin     # load an image by hand
    tools/logicport.py scan                         # initialise, dump registers
    tools/logicport.py threshold                    # sweep the logic threshold

The installer comes from [pctestinstruments.com](http://www.pctestinstruments.com/downloads.htm).
The firmware belongs to Intronix and stays out of this repository.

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
