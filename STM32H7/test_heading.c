#include "heading.h"
#include <stdio.h>
#include <assert.h>
static void feed(Heading *h,int n,float z,float noise){
    for(int i=0;i<n;i++){
        const float a[3]={0.03f,-0.02f,0.998f};
        const float g[3]={0.04f,-0.09f,z+(i%2?noise:-noise)};
        heading_step(h,g,a);
    }
}
int main(void){
    Heading h={.yaw=0};
    feed(&h,2200,20,0);
    assert(!h.calibrated && h.yaw==0);
    feed(&h,1999,0.14f,1);
    assert(!h.calibrated);
    feed(&h,1,0.14f,0);
    assert(h.calibrated && h.still && fabsf(h.bias[2]-0.14f)<0.002f);
    for(int i=0;i<600;i++) feed(&h,1000,0.14f+i*0.0004f,1);
    printf("600 s rest: %.4f deg; bias %.4f dps\n",h.yaw,h.bias[2]);
    assert(h.still && fabsf(h.yaw)<0.01f);
    float bias=h.bias[2];
    feed(&h,10000,bias+1,0);
    printf("1 dps x 10 s: %.4f deg\n",h.yaw);
    assert(fabsf(h.yaw-10)<0.01f && !h.still);
    feed(&h,1000,bias,0);
    assert(h.still);
    feed(&h,1000,bias+90,0);
    assert(fabsf(h.yaw-100)<0.02f);
    feed(&h,1200,bias,0);
    heading_zero(&h);
    assert(h.yaw==0 && h.pending==0);
    feed(&h,2000,bias-45,0);
    assert(fabsf(h.yaw+90)<0.02f);
    heading_gap(&h);
    assert(h.calibrated && !h.still && h.window.n==0);
    feed(&h,1000,bias,0);
    assert(h.still);
    heading_zero(&h);
    feed(&h,100,bias+6,0);
    feed(&h,400,bias,0);
    assert(fabsf(h.yaw-0.6f)<0.001f);
    feed(&h,1000,bias,0);
    assert(h.still);
    feed(&h,100,bias+0.2f,0);
    heading_zero(&h);
    feed(&h,100,bias+45,0);
    assert(fabsf(h.yaw-4.5f)<0.001f);
    feed(&h,1000,bias,0);
    assert(h.still);
    heading_zero(&h);
    for(int j=0;j<600;j++){
        const float shock[3]={0,0,1.3f}, g[3]={0,0,bias+18};
        heading_step(&h,g,shock);
        feed(&h,500,bias+(j%2?0.51f:-0.51f),0.7f);
    }
    assert(h.still && fabsf(h.yaw)<0.001f && h.rejected>=600);
    feed(&h,1000,bias+90,0);
    assert(!h.still && fabsf(h.yaw-90)<0.02f);
    feed(&h,1000,bias,0);
    heading_zero(&h);
    for(int i=0;i<50;i++){
        const float a[3]={0,0,1.4f}, g[3]={0,0,bias+0.5f};
        heading_step(&h,g,a);
    }
    feed(&h,450,bias,0);
    assert(h.still && h.yaw==0);
    feed(&h,1000,bias-90,0);
    assert(!h.still && fabsf(h.yaw+90)<0.02f);
    puts("PASS");
}
