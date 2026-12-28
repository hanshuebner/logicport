# sigrok driver

The driver `intronix-logicport` captures at 1 kHz to 500 MHz or with an external
clock, and triggers on edges and patterns in one or two stages.

`sigrok/intronix-logicport.patch` applies to libsigrok 0bc24877. It is
developed in a clone next to this repository, `../libsigrok`:

    git am ../logicport/sigrok/intronix-logicport.patch
    ./autogen.sh && mkdir build && cd build
    ../configure --disable-bindings --prefix=$PWD/../inst && make install

The driver looks for three FPGA images, here in `firmware/sigrok`.
[tools/extract_firmware.py](development.md#tools) gets them from the vendor's installer:

    cp firmware/image7.bin firmware/sigrok/intronix-logicport-200mhz.fw
    cp firmware/image6.bin firmware/sigrok/intronix-logicport-500mhz.fw
    cp firmware/image5.bin firmware/sigrok/intronix-logicport-state.fw

`tools/sigrok-cli` runs Homebrew's sigrok-cli with that library and firmware:

    tools/sigrok-cli -d intronix-logicport --show
    tools/sigrok-cli -d intronix-logicport -c samplerate=100m -t CLK1=r --samples 5000 -o test.sr
    tools/sigrok-cli -d intronix-logicport -c external_clock=on:clock_edge=rising -t D9=r --samples 2000 -o test.sr
    tools/sigrok-cli -d intronix-logicport -c samplerate=1m -t D9=fr --samples 5000 -o test.sr

`D9=fr` waits for a falling, then a rising edge.

The memory of the LogicPort has 2048 slots, and a new slot is used when an enabled
channel changes. A session therefore holds as many samples as fit, which can be
fewer than `--samples` asks for. With fewer channels enabled (`-C D0,D1`) captures
get longer.

## PulseView

`tools/pulseview` starts a PulseView that is built against the same library, from
`../pulseview/build`. It needs libsigrokdecode from git, installed into
`../libsigrok/inst`, and libsigrok's C++ bindings.

    export PKG_CONFIG_PATH=$PWD/../libsigrok/inst/lib/pkgconfig:$(brew --prefix glibmm@2.66)/lib/pkgconfig
    cmake -S ../pulseview -B ../pulseview/build -DCMAKE_POLICY_VERSION_MINIMUM=3.5 \
        -DWrapOpenGL_AGL=$(xcrun --show-sdk-path)/System/Library/Frameworks/OpenGL.framework
    make -C ../pulseview/build
