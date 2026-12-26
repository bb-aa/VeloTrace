#include "stream_decoder.h"
#include <stdio.h>
#include <assert.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif
int main(int argc,char **argv){
    assert(epath_protocol_selftest()==0);
    stream_decoder_t d={.used=0};
    epath_frame_t f={.sync=0xaa55,.type=1,.seq=0xffffffffu},out;
    epath_frame_seal(&f);
    uint8_t *wire=(uint8_t*)&f;
    unsigned ok=0,bad=0;
    for(int pass=0;pass<4;pass++){
        for(unsigned i=0;i<56;i++){
            if(pass==1 && i==29) continue;
            int r=stream_byte(&d,wire[i]^(pass==2 && i==12),&out);
            if(r<0) bad++;
            if(r>0){assert(!memcmp(&out,&f,56));ok++;}
        }
    }
    assert(ok==2 && bad==2);
#ifdef _WIN32
    _setmode(_fileno(stdout),_O_BINARY);
#endif
    fprintf(stderr,"CRC and resync PASS\n");
    for(int k=1;k<argc;k++){
        FILE *in=fopen(argv[k],"rb");
        assert(in);
        int c;
        d=(stream_decoder_t){.used=0};
        while((c=fgetc(in))!=EOF)
            if(stream_byte(&d,(uint8_t)c,&out)==1)
                assert(fwrite(&out,1,56,stdout)==56);
        fclose(in);
    }
    return 0;
}
