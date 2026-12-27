# logicport

Work towards a sigrok driver for the Intronix LogicPort LA1034 logic analyzer.

State: the FPGA configures, registers can be read and written, and the live
state of all inputs and the logic threshold work. Acquisition is open. See
[docs/protocol.md](docs/protocol.md).

## Tools

Need `uv`, `7z` and libusb.

    tools/extract_firmware.py logicport_2371.exe    # writes firmware/image*.bin
    tools/logicport.py probe                        # descriptors, EEPROM, pins
    tools/logicport.py load firmware/image7.bin     # after each power-up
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
