/**
 * 固件版本（唯一来源）
 *
 * 规则：主.次.修订
 *   主版本：协议/存储格式不兼容变更
 *   次版本：新增功能（向后兼容）
 *   修订：  缺陷修复
 *
 * 变更记录写入仓库根 README.md 的“版本历史”一节。
 */
#ifndef __FW_VERSION_H
#define __FW_VERSION_H

#define EPATH_FW_VERSION_STR   "2.1.2"
#define EPATH_FW_VERSION_NUM   0x020102u   /* 0xMMmmrr：2.1.2 */

#endif /* __FW_VERSION_H */
