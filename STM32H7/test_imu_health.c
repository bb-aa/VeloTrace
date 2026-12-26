/* Each case returns zero on success. Pure code, no hardware or HAL. */
#include "imu_health.h"
int isolated_id(void) {
    ImuHealth h={0};
    if(imu_probe_result(&h,0,0xff) || h.next_probe!=1) return 1;
    if(imu_probe_result(&h,0,0x1e)) return 2;
    return h.id_bad!=1 || h.last_bad_id!=255 || h.id_retries!=1 || h.id_streak!=0 || h.next_probe!=1000;
}
int persistent_id(void) {
    ImuHealth h={0};
    if(imu_probe_result(&h,1,0) || imu_probe_result(&h,0,0)) return 1;
    return imu_probe_result(&h,0,0)!=IMU_BAD_ID || h.id_spi!=1 || h.id_bad!=2;
}
int zero_threshold(void) {
    ImuHealth h={.zero_run=48};
    if(imu_sample_result(&h,0,1) || imu_sample_result(&h,0,0) || h.zero_run) return 1;
    h.zero_run=49;
    return imu_sample_result(&h,0,1)!=IMU_ZERO_RUN || h.zero_peak!=50;
}
int bus_errors(void) {
    ImuHealth h={0};
    if(imu_sample_result(&h,1,0) || imu_sample_result(&h,0,0)) return 1;
    if(imu_sample_result(&h,1,0) || imu_sample_result(&h,1,0)) return 2;
    return imu_sample_result(&h,1,0)!=IMU_BUS_FAULT;
}
