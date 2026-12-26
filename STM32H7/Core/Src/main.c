/* USER CODE BEGIN Header */
/**
  ******************************************************************************
  * @file           : main.c
  * @brief          : Main program body
  ******************************************************************************
  * @attention
  *
  * Copyright (c) 2026 STMicroelectronics.
  * All rights reserved.
  *
  * This software is licensed under terms that can be found in the LICENSE file
  * in the root directory of this software component.
  * If no LICENSE file comes with this software, it is provided AS-IS.
  *
  ******************************************************************************
  */
/* USER CODE END Header */
/* Includes ------------------------------------------------------------------*/
#include "debug_data.h"
#include "main.h"
#include "bench.h"
#include "spi.h"
#include "usart.h"
#include "gpio.h"

/* Private includes ----------------------------------------------------------*/
/* USER CODE BEGIN Includes */
#include "imu_app.h"
#include "ads1220.h"
#include "log_store.h"
#include "epath_tx.h"
#include "frame_queue.h"
#include "app_sched.h"
#include "sd_log.h"
/* USER CODE END Includes */

/* Private typedef -----------------------------------------------------------*/
/* USER CODE BEGIN PTD */

/* USER CODE END PTD */

/* Private define ------------------------------------------------------------*/
/* USER CODE BEGIN PD */

/* USER CODE END PD */

/* Private macro -------------------------------------------------------------*/
/* USER CODE BEGIN PM */

/* USER CODE END PM */

/* Private variables ---------------------------------------------------------*/

/* USER CODE BEGIN PV */
/* USART3 中断接收的单字节缓冲 */
static uint8_t s_uart_rx_byte;
/* USER CODE END PV */

/* Private function prototypes -----------------------------------------------*/
void SystemClock_Config(void);
static void MPU_Config(void);
/* USER CODE BEGIN PFP */

/* USER CODE END PFP */

/* Private user code ---------------------------------------------------------*/
/* USER CODE BEGIN 0 */

/**
  * @brief USART3 接收完成中断回调：字节交给日志模块解析命令，随即挂下一次接收。
  *        中断优先级 5，与 HAL 的 SysTick（0）兼容，可在中断里安全调用。
  */
void HAL_UART_RxCpltCallback(UART_HandleTypeDef *huart)
{
  if (huart->Instance == USART3)
  {
    LOG_RxByte(s_uart_rx_byte);
    (void)HAL_UART_Receive_IT(&huart3, &s_uart_rx_byte, 1u);
  }
}

void HAL_UART_ErrorCallback(UART_HandleTypeDef *huart)
{
  if (huart->Instance == USART3)
  {
    LOG_RxByte(0); /* drop corrupt line through next delimiter */
    (void)HAL_UART_Receive_IT(&huart3, &s_uart_rx_byte, 1u);
  }
}

/* USER CODE END 0 */

/**
  * @brief  The application entry point.
  * @retval int
  */
int main(void)
{

  /* USER CODE BEGIN 1 */

  /* USER CODE END 1 */

  /* MPU Configuration--------------------------------------------------------*/
  MPU_Config();
  SCB_EnableICache();
  SCB_EnableDCache();

  /* MCU Configuration--------------------------------------------------------*/

  /* Reset of all peripherals, Initializes the Flash interface and the Systick. */
  HAL_Init();

  /* USER CODE BEGIN Init */
	

  /* USER CODE END Init */

  /* Configure the system clock */
  SystemClock_Config();

  /* USER CODE BEGIN SysInit */

  /* USER CODE END SysInit */

  /* Initialize all configured peripherals */
  MX_GPIO_Init();
  MX_SPI2_Init();
  MX_USART3_UART_Init();
  MX_SPI4_Init();
  MX_SPI3_Init();
  /* USER CODE BEGIN 2 */
  ADS1220_Init();  /* ADS1220 上电复位 + 配置回读 */
  IMU_AppInit();   /* BMI088 初始化 + 陀螺零偏校准 + 协议自检 */
  (void)LOG_Init(); /* W25N01G NAND：读 ID + 写会话头 + 准备数据区 */

  /* 1 kHz 全速采集链路：DMA 发送 + 出帧队列 + SD 卡落盘 */
  EPATH_TxInit();
  FRAME_Init();
#if EPATH_ENABLE_SD
  (void)SDLOG_Init();   /* 挂载 SD 卡并打开本次会话文件（失败不阻塞） */
#endif

  /* USART3 中断接收：命令字节不再依赖主循环轮询，
   * 阻塞发送（发帧/导出）期间也不会丢命令 */
  (void)HAL_UART_Receive_IT(&huart3, &s_uart_rx_byte, 1u);

  /* 启动 1 kHz 采样：先开 ADS1220 DRDY 外部中断（EXTI2），再开 TIM6 1 kHz 节拍 */
  Bench_Init();
  DBGMCU->CR |= DBGMCU_CR_DBG_SLEEPD1;
  SCB->SCR &= ~SCB_SCR_SLEEPDEEP_Msk;
  APP_SchedInit();
  /* USER CODE END 2 */

  /* Infinite loop */
  /* USER CODE BEGIN WHILE */
  while (1)
  {
    /* USER CODE END WHILE */

    /* USER CODE BEGIN 3 */
    static uint32_t last_blink = 0;
    uint32_t now = HAL_GetTick();
    uint8_t frame[56];

    /* 采样已在 1 kHz 中断里完成；这里把帧队列写入 NAND + SD 卡（允许短时阻塞） */
    for(unsigned budget=0; budget<64 && FRAME_Pop(frame,sizeof frame); ++budget)
    {
      LOG_Append(frame, (uint16_t)sizeof(frame));

    }

    Debug_Update();
    Bench_Task();
    IMU_Service();
    ADS1220_Task();  /* DRDY 静默看门狗 / 失败重初始化 */
    LOG_Tick();      /* 空闲超时把 NAND 页缓冲落盘 */

    /* 命令接收已改为 USART3 中断（见 HAL_UART_RxCpltCallback），
     * 这里只推进导出状态机，每次发一小块 */
    LOG_DumpStep();

#if EPATH_ENABLE_SD
    SDLOG_Task();    /* 把 SD 缓冲刷进 FatFs（分段写入 + f_sync） */
#endif

    static int last_load = -1;
    GPIO_PinState load = recording && (SDLOG_IsReady() || (LOG_Info()->ready && (now%200u)<100u)) ? GPIO_PIN_SET : GPIO_PIN_RESET;
    if ((int)load != last_load) {
      HAL_GPIO_WritePin(GPIOD, GPIO_PIN_3, load);
      last_load = (int)load;
    }
    /* READY 灯 1 Hz 非阻塞闪烁 */
    if ((now - last_blink) >= 500u)
    {
      last_blink = now;
      HAL_GPIO_TogglePin(GPIOD, GPIO_PIN_2);
    }
    /* TIM6 and all other interrupts remain enabled during shallow sleep. */
    if (!FRAME_Count() && !LOG_IsDumping() &&
        !(back_pending && SDLOG_IsReady()) && HAL_GetTick() == now) {
      __DSB();
      __WFI();
      __ISB();
    }
  }
  /* USER CODE END 3 */
}

/**
  * @brief System Clock Configuration
  * @retval None
  */
void SystemClock_Config(void)
{
  RCC_OscInitTypeDef RCC_OscInitStruct = {0};
  RCC_ClkInitTypeDef RCC_ClkInitStruct = {0};

  /** Supply configuration update enable
  */
  HAL_PWREx_ConfigSupply(PWR_LDO_SUPPLY);

  /** Configure the main internal regulator output voltage
  */
  __HAL_PWR_VOLTAGESCALING_CONFIG(PWR_REGULATOR_VOLTAGE_SCALE1);

  while(!__HAL_PWR_GET_FLAG(PWR_FLAG_VOSRDY)) {}

  /** Initializes the RCC Oscillators according to the specified parameters
  * in the RCC_OscInitTypeDef structure.
  */
  RCC_OscInitStruct.OscillatorType = RCC_OSCILLATORTYPE_HSE;
  RCC_OscInitStruct.HSEState = RCC_HSE_ON;
  RCC_OscInitStruct.PLL.PLLState = RCC_PLL_ON;
  RCC_OscInitStruct.PLL.PLLSource = RCC_PLLSOURCE_HSE;
  RCC_OscInitStruct.PLL.PLLM = 3;
  RCC_OscInitStruct.PLL.PLLN = 48;
  RCC_OscInitStruct.PLL.PLLP = 1;
  RCC_OscInitStruct.PLL.PLLQ = 4;
  RCC_OscInitStruct.PLL.PLLR = 2;
  RCC_OscInitStruct.PLL.PLLRGE = RCC_PLL1VCIRANGE_3;
  RCC_OscInitStruct.PLL.PLLVCOSEL = RCC_PLL1VCOWIDE;
  RCC_OscInitStruct.PLL.PLLFRACN = 0;
  if (HAL_RCC_OscConfig(&RCC_OscInitStruct) != HAL_OK)
  {
    Error_Handler();
  }

  /** Initializes the CPU, AHB and APB buses clocks
  */
  RCC_ClkInitStruct.ClockType = RCC_CLOCKTYPE_HCLK|RCC_CLOCKTYPE_SYSCLK
                              |RCC_CLOCKTYPE_PCLK1|RCC_CLOCKTYPE_PCLK2
                              |RCC_CLOCKTYPE_D3PCLK1|RCC_CLOCKTYPE_D1PCLK1;
  RCC_ClkInitStruct.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
  RCC_ClkInitStruct.SYSCLKDivider = RCC_SYSCLK_DIV1;
  RCC_ClkInitStruct.AHBCLKDivider = RCC_HCLK_DIV2;
  RCC_ClkInitStruct.APB3CLKDivider = RCC_APB3_DIV2;
  RCC_ClkInitStruct.APB1CLKDivider = RCC_APB1_DIV2;
  RCC_ClkInitStruct.APB2CLKDivider = RCC_APB2_DIV2;
  RCC_ClkInitStruct.APB4CLKDivider = RCC_APB4_DIV2;

  if (HAL_RCC_ClockConfig(&RCC_ClkInitStruct, FLASH_LATENCY_4) != HAL_OK)
  {
    Error_Handler();
  }
}

/* USER CODE BEGIN 4 */

/* USER CODE END 4 */

 /* MPU Configuration */

void MPU_Config(void)
{
  MPU_Region_InitTypeDef MPU_InitStruct = {0};

  /* Disables the MPU */
  HAL_MPU_Disable();

  /** Initializes and configures the Region and the memory to be protected
  */
  MPU_InitStruct.Enable = MPU_REGION_ENABLE;
  MPU_InitStruct.Number = MPU_REGION_NUMBER0;
  MPU_InitStruct.BaseAddress = 0x0;
  MPU_InitStruct.Size = MPU_REGION_SIZE_4GB;
  MPU_InitStruct.SubRegionDisable = 0x87;
  MPU_InitStruct.TypeExtField = MPU_TEX_LEVEL0;
  MPU_InitStruct.AccessPermission = MPU_REGION_NO_ACCESS;
  MPU_InitStruct.DisableExec = MPU_INSTRUCTION_ACCESS_DISABLE;
  MPU_InitStruct.IsShareable = MPU_ACCESS_SHAREABLE;
  MPU_InitStruct.IsCacheable = MPU_ACCESS_NOT_CACHEABLE;
  MPU_InitStruct.IsBufferable = MPU_ACCESS_NOT_BUFFERABLE;

  HAL_MPU_ConfigRegion(&MPU_InitStruct);
  /* Enables the MPU */
  HAL_MPU_Enable(MPU_PRIVILEGED_DEFAULT);

}

/**
  * @brief  This function is executed in case of error occurrence.
  * @retval None
  */
void Error_Handler(void)
{
  /* USER CODE BEGIN Error_Handler_Debug */
  /* User can add his own implementation to report the HAL error return state */
  __disable_irq();
  while (1)
  {
  }
  /* USER CODE END Error_Handler_Debug */
}
#ifdef USE_FULL_ASSERT
/**
  * @brief  Reports the name of the source file and the source line number
  *         where the assert_param error has occurred.
  * @param  file: pointer to the source file name
  * @param  line: assert_param error line source number
  * @retval None
  */
void assert_failed(uint8_t *file, uint32_t line)
{
  /* USER CODE BEGIN 6 */
  /* User can add his own implementation to report the file name and line number,
     ex: printf("Wrong parameters value: file %s on line %d\r\n", file, line) */
  /* USER CODE END 6 */
}
#endif /* USE_FULL_ASSERT */
