#pragma once
#include "epath_protocol.h"
#include <string.h>

/* Accept a byte stream, including split headers, corrupt frames and text.
 * Return 1 with a verified frame, -1 on a bad candidate, 0 otherwise. */
typedef struct {
    uint8_t data[EPATH_FRAME_SIZE];
    size_t used;
} stream_decoder_t;

static inline int stream_byte(stream_decoder_t *s,uint8_t c,epath_frame_t *out)
{
    if(!s->used && c!=EPATH_SYNC0) return 0;
    s->data[s->used++]=c;
    if(s->used>=2 && s->data[1]!=EPATH_SYNC1){
        s->data[0]=c;
        s->used=(c==EPATH_SYNC0);
        return 0;
    }
    if(s->used<sizeof s->data) return 0;
    memcpy(out,s->data,sizeof *out);
    if(epath_frame_valid(out)){
        s->used=0;
        return 1;
    }
    /* A lost UART byte may put the next sync inside this candidate. */
    size_t i=1;
    while(i<s->used && (s->data[i]!=EPATH_SYNC0 ||
           (i+1<s->used && s->data[i+1]!=EPATH_SYNC1))) ++i;
    s->used-=i;
    memmove(s->data,s->data+i,s->used);
    return -1;
}
