#!/bin/sh
# Build FTD2XX.dll (32-bit, undecorated export names) into the given directory.
cd "$(dirname "$0")" && exec i686-w64-mingw32-gcc -O2 -Wall -shared -static -o "${1:-.}/FTD2XX.dll" ftd2xx.c -Wl,--kill-at -lws2_32
