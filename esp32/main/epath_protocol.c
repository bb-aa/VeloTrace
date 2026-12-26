#include "epath_protocol.h"

#include <string.h>

_Static_assert(sizeof(epath_frame_t) == EPATH_FRAME_SIZE, "ePath frame must be 56 bytes");
_Static_assert(offsetof(epath_frame_t, crc16) == EPATH_FRAME_SIZE - 2, "crc16 must be last");

uint16_t epath_crc16(const uint8_t *data, size_t len, uint16_t init)
{
    uint16_t crc = init;
    for (size_t i = 0; i < len; ++i) {
        crc ^= (uint16_t)data[i] << 8;
        for (int bit = 0; bit < 8; ++bit) {
            if (crc & 0x8000u) {
                crc = (uint16_t)((crc << 1) ^ 0x1021u);
            } else {
                crc = (uint16_t)(crc << 1);
            }
        }
    }
    return crc;
}

uint16_t epath_frame_seal(epath_frame_t *frame)
{
    frame->crc16 = epath_crc16((const uint8_t *)frame, EPATH_FRAME_SIZE - 2, EPATH_CRC_INIT);
    return frame->crc16;
}

int epath_frame_valid(const epath_frame_t *frame)
{
    if (frame->sync != 0xAA55u) {
        return 0;
    }
    if (frame->type != EPATH_FRAME_TYPE) {
        return 0;
    }
    uint16_t crc = epath_crc16((const uint8_t *)frame, EPATH_FRAME_SIZE - 2, EPATH_CRC_INIT);
    return crc == frame->crc16;
}

int epath_protocol_selftest(void)
{
    static const uint8_t vec[] = "123456789";
    if (epath_crc16(vec, 9, EPATH_CRC_INIT) != 0x29B1u) {
        return -1;
    }

    epath_frame_t f;
    memset(&f, 0, sizeof(f));
    f.sync = 0xAA55u;
    f.type = EPATH_FRAME_TYPE;
    f.valid_flags = 0x1F;
    f.seq = 42;
    epath_frame_seal(&f);

    const uint8_t expect_head[] = {0x55, 0xAA, 0x01, 0x1F, 0x2A, 0x00};
    if (memcmp(&f, expect_head, sizeof(expect_head)) != 0) {
        return -2;
    }
    return epath_frame_valid(&f) ? 0 : -3;
}
