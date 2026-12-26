#ifndef MOTO_HEADING_H
#define MOTO_HEADING_H
#include <stdint.h>
#include <math.h>

/* Inputs: 1 kHz median-filtered gyro (deg/s) and acceleration (g).
 * A six-axis IMU cannot distinguish an arbitrarily slow turn from drift. */
typedef struct {
    float g[3], a[3], gg, aa;
    unsigned n,na;
} HeadingWindow;

typedef struct {
    HeadingWindow window;
    float bias[3], yaw, pending;
    unsigned calibrated, still, quiet_windows;
    unsigned shock, burst, exits, rejected, reason;
    float burst_turn;
} Heading;

static inline void heading_gap(Heading *h)
{
    h->window=(HeadingWindow){.n=0};
    h->pending=0;
    h->burst_turn=0;
    h->burst=0;
    h->shock=0;
    h->quiet_windows=h->still=0;
}

static inline void heading_zero(Heading *h)
{
    h->yaw=0;
    h->pending=h->burst_turn=0;
    h->burst=0;
    h->window=(HeadingWindow){.n=0};
}

static inline void heading_step(Heading *h,const float g[3],const float a[3])
{
    HeadingWindow *w=&h->window;
    float a2=0, peak=0;
    for(unsigned k=0;k<3;k++){
        a2+=a[k]*a[k];
        float d=fabsf(g[k]-h->bias[k]);
        if(d>peak) peak=d;
    }
    /* Ignore isolated excursions only at confirmed rest. On a sustained
       turn release all three samples together, including the onset. */
    /* An acceleration shock alone is not evidence of rotation. Keep
       integrating gyro in the pending window. Bound the acceleration
       outlier holdoff to 100 samples, never mask a gyro burst. */
    int shock=a2<0.81f || a2>1.21f;
    if(!shock) h->shock=0;
    int ignore_acc=shock && h->still && peak<=12.f && ++h->shock<=100;
    if(ignore_acc) h->rejected++;
    if(peak>12.f || (shock && !ignore_acc)){
        if(h->calibrated){
            h->burst_turn+=(g[2]-h->bias[2])*0.001f;
            if(h->still && ++h->burst<3) return;
            if(h->still){h->exits++; h->reason=peak>12.f?1:2;}
            h->yaw+=h->pending+h->burst_turn;
        }
        heading_gap(h);
        return;
    }
    if(h->burst){
        h->rejected+=h->burst;
        h->burst=0;
        h->burst_turn=0;
    }
    for(unsigned k=0;k<3;k++){
        if(!ignore_acc) w->a[k]+=a[k];
        w->g[k]+=g[k];
        w->gg+=g[k]*g[k];
    }
    if(!ignore_acc){w->aa+=a2;w->na++;}
    w->n++;
    if(h->calibrated){
        float delta=(g[2]-h->bias[2])*0.001f;
        if(h->still) h->pending+=delta;
        else h->yaw+=delta;
    }
    if(w->n<(h->calibrated ? 500u : 2000u)) return;
    float inv=1.f/w->n, ai=w->na?1.f/w->na:0.f, av=w->aa*ai, gv=w->gg*inv;
    float mean[3],limit=h->calibrated ? (h->still ? 0.75f : 0.40f) : 2.f;
    int quiet=w->na>=w->n/2,track=w->na==w->n;
    for(unsigned k=0;k<3;k++){
        float am=w->a[k]*ai;
        mean[k]=w->g[k]*inv;
        av-=am*am;
        gv-=mean[k]*mean[k];
        float err=fabsf(mean[k]-h->bias[k]);
        if(err>limit) quiet=0;
        if(err>0.30f) track=0;
    }
    *w=(HeadingWindow){.n=0};
    if(!quiet || av>(h->still?0.0025f:0.001225f) || gv>36.f){
        if(h->still){h->exits++; h->reason=!quiet?3:(gv>36.f?4:5);}
        h->yaw+=h->pending;
        h->pending=0;
        h->still=h->quiet_windows=0;
        return;
    }
    if(!h->calibrated){
        for(unsigned k=0;k<3;k++) h->bias[k]=mean[k];
        h->calibrated=h->still=1;
        h->quiet_windows=2;
    } else {
        if(h->quiet_windows<2) h->quiet_windows++;
        h->still=h->quiet_windows>=2;
        if(h->still && track && av<0.001225f){
            /* Track slow thermal drift only during confirmed rest. */
            for(unsigned k=0;k<3;k++)
                h->bias[k]+=0.05f*(mean[k]-h->bias[k]);
        }
    }
    h->pending=h->burst_turn=0;
    h->burst=0;
    h->window=(HeadingWindow){.n=0};
}
#endif
