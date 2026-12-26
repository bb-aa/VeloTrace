/* Track this boot's NAND pages during SD outages. Pages may overlap SD data.
 * Keep a separate file, never manufacture missing raw conversions. */
#include "bench.h"
#include "epath.h"
#include "sd_log.h"
#include "log_store.h"
#include "w25n01g.h"
#include "ff.h"
#include "main.h"
#include <stdio.h>
#include <string.h>
#define CAP 65536u
static uint16_t pages[CAP] __attribute__((section(".ram_axi"),aligned(32)));
static uint32_t first,expected;
uint32_t back_pending,back_lost;
static FIL file;
static uint8_t data[2048] __attribute__((aligned(32)));
void Bench_Page(uint16_t page,uint32_t generation){
    static uint32_t drops,errors,history;
    uint32_t d=SDLOG_Drops(),e=SDLOG_Errors();
    int need=!SDLOG_HasMedia() || drops!=d || errors!=e;
    drops=d; errors=e;
    /* Keep physical mapping even when healthy. Only extend the recovery
       interval during an outage. Include recent possibly unsynced pages. */
    if(history<CAP) history++;
    if(back_pending && generation-expected>=CAP){
        first=(first+1)%CAP;
        expected++;
        back_pending--;
        back_lost++;
    }
    pages[generation%CAP]=page;
    if(!need) return;
    if(!back_pending){
        unsigned overlap=history<12?history:12;
        expected=generation-(overlap-1);
        first=expected%CAP;
    }
    back_pending=generation-expected+1;
}
static void pop(void){
    first=(first+1)%CAP;
    expected++;
    back_pending--;
}
void Bench_Backfill(unsigned file_id){
    static uint32_t retry;
    static int waiting;
    if(!back_pending || LOG_IsDumping() || (waiting && (int32_t)(HAL_GetTick()-retry)<0)) return;
    waiting=0;
    if(W25N_PageRead(pages[first],data,sizeof data)!=W25N_OK){
        back_lost++; pop(); return;
    }
    uint32_t h[4];
    memcpy(h,data+2016,sizeof h);
    if(h[0]!=0x45504C47 || h[1]!=expected || h[2]!=~expected || !h[3] || h[3]>36){
        back_lost++; pop(); return;
    }
    for(unsigned i=0;i<h[3];i++){
        uint8_t *p=data+56*i;
        if(EPATH_Crc16(p,54,0xffff)!=(p[54]+256*p[55])){
            back_lost++; pop(); return;
        }
    }
    char name[20];
    snprintf(name,sizeof name,"0:RB%04u.PG",file_id);
    UINT n=0;
    if(f_open(&file,name,FA_OPEN_ALWAYS|FA_WRITE)==FR_OK){
        DWORD end=f_size(&file);
        int ok=end%2048==0 && f_lseek(&file,end)==FR_OK &&
            f_write(&file,data,sizeof data,&n)==FR_OK && n==sizeof data;
        if(f_close(&file)==FR_OK && ok){pop();return;}
    }
    waiting=1;
    retry=HAL_GetTick()+1000;
}
