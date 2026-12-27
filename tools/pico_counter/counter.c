// Test signal for the LogicPort: a 10-bit binary counter on GP0-GP9 with its
// clock on GP10. The pins are read back once a second and the result is
// printed on the USB serial port.

#include <stdio.h>

#include "hardware/clocks.h"
#include "hardware/dma.h"
#include "hardware/pio.h"
#include "pico/stdlib.h"

#include "counter.pio.h"

#define DATA_BITS 10
#define DATA_MASK ((1u << DATA_BITS) - 1)
#define CLOCK_PIN 10
#define PIN_COUNT 11
#define PIN_MASK ((1u << PIN_COUNT) - 1)

#define WORDS 4096
static uint32_t capture[WORDS]; // two samples per word, the older one on top

static void start_counter(void) {
    PIO pio = pio0;
    uint sm = 0;
    uint offset = pio_add_program(pio, &counter_program);
    pio_sm_config c = counter_program_get_default_config(offset);
    sm_config_set_out_pins(&c, 0, DATA_BITS);
    sm_config_set_sideset_pins(&c, CLOCK_PIN);
    sm_config_set_clkdiv_int_frac(&c, COUNTER_DIV, 0);
    for (uint pin = 0; pin < PIN_COUNT; pin++)
        pio_gpio_init(pio, pin);
    pio_sm_set_consecutive_pindirs(pio, sm, 0, PIN_COUNT, true);
    pio_sm_init(pio, sm, offset, &c);
    pio_sm_exec(pio, sm, pio_encode_mov_not(pio_x, pio_null) | pio_encode_sideset(1, 0));
    pio_sm_set_enabled(pio, sm, true);
}

static uint sampler_offset;
static int dma_channel;

static void init_sampler(void) {
    sampler_offset = pio_add_program(pio1, &sampler_program);
    dma_channel = dma_claim_unused_channel(true);
}

static void sample_pins(void) {
    pio_sm_config c = sampler_program_get_default_config(sampler_offset);
    sm_config_set_in_pins(&c, 0);
    sm_config_set_in_shift(&c, false, true, 2 * PIN_COUNT);
    sm_config_set_fifo_join(&c, PIO_FIFO_JOIN_RX);
    pio_sm_init(pio1, 0, sampler_offset, &c);

    dma_channel_config d = dma_channel_get_default_config(dma_channel);
    channel_config_set_read_increment(&d, false);
    channel_config_set_write_increment(&d, true);
    channel_config_set_dreq(&d, pio_get_dreq(pio1, 0, false));
    channel_config_set_high_priority(&d, true);
    dma_channel_configure(dma_channel, &d, capture, &pio1->rxf[0], WORDS, true);

    pio1->fdebug = 1u << (PIO_FDEBUG_RXSTALL_LSB + 0);
    pio_sm_set_enabled(pio1, 0, true);
    dma_channel_wait_for_finish_blocking(dma_channel);
    pio_sm_set_enabled(pio1, 0, false);
}

static uint32_t sample(uint i) {
    return (i & 1 ? capture[i / 2] : capture[i / 2] >> PIN_COUNT) & PIN_MASK;
}

static void check(void) {
    uint edges = 0, first = 0, last = 0, bad_count = 0, bad_stable = 0;
    uint32_t value = 0, seen_low = 0, seen_high = 0;
    for (uint i = 1; i < 2 * WORDS; i++) {
        uint32_t before = sample(i - 1), now = sample(i);
        seen_high |= now;
        seen_low |= ~now & PIN_MASK;
        if (!(now >> CLOCK_PIN))
            continue;
        if ((before ^ now) & DATA_MASK)
            bad_stable++; // data moved into or during the high phase
        if (before >> CLOCK_PIN)
            continue;
        if (edges && (now & DATA_MASK) != ((value + 1) & DATA_MASK))
            bad_count++;
        value = now & DATA_MASK;
        if (!edges++)
            first = i;
        last = i;
    }
    uint32_t khz = clock_get_hz(clk_sys) / 1000;
    uint32_t rate = edges > 1 ? (uint64_t)khz * (edges - 1) / (last - first) : 0;
    bool ok = edges > 1 && !bad_count && !bad_stable && (seen_low & seen_high) == PIN_MASK;
    printf("%s clock %lu kHz, %u edges, %u count errors, %u stability errors, toggling 0x%03lx\n",
           ok ? "ok" : "FAIL", (unsigned long)rate, edges, bad_count, bad_stable,
           (unsigned long)(seen_low & seen_high));
}

int main(void) {
    set_sys_clock_khz(120000, true); // 10 MHz counter clock with a whole-number divider
    start_counter();
    stdio_init_all();
    init_sampler();
    while (true) {
        sample_pins();
        check();
        sleep_ms(1000);
    }
}
