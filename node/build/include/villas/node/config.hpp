/* Static server configuration
 *
 * This file contains some compiled-in settings.
 * This settings are not part of the configuration file.
 *
 * Author: Steffen Vogel <post@steffenvogel.de>
 * SPDX-FileCopyrightText: 2014-2023 Institute for Automation of Complex Power Systems, RWTH Aachen University
 * SPDX-License-Identifier: Apache-2.0
 */

#pragma once

#include <villas/config.hpp>

// Default number of values in a sample.
#define DEFAULT_SAMPLE_LENGTH 64u
#define DEFAULT_QUEUE_LENGTH 1024u
#define MAX_SAMPLE_LENGTH 512u
#define DEFAULT_FORMAT_BUFFER_LENGTH 4096u

/* Number of hugepages which are requested from the the kernel.
 * @see https://www.kernel.org/doc/Documentation/vm/hugetlbpage.txt
 */
#define DEFAULT_NR_HUGEPAGES 100

// Socket priority.
#define SOCKET_PRIO 7

// Protocol numbers.
#define IPPROTO_VILLAS 137
#define ETH_P_VILLAS 0xBABE

// Required kernel version.
#define KERNEL_VERSION_MAJ 3
#define KERNEL_VERSION_MIN 6

// Available features.
#define WITH_WEB
#define WITH_NODE_WEBSOCKET
/* #undef WITH_NODE_WEBRTC */
#define WITH_API
#define WITH_HOOKS
#define WITH_CONFIG
/* #undef WITH_GRAPHVIZ */
/* #undef WITH_FPGA */

// OS headers.
#define HAS_EVENTFD
#define HAS_SEMAPHORE

// Available libraries.
#define PROTOBUF_FOUND
#define LIBNL3_ROUTE_FOUND
#define IBVERBS_FOUND
/* #undef LUAJIT_FOUND */

// Library features.
/* #undef LWS_DEFLATE_FOUND */
/* #undef REDISPP_WITH_TLS */
/* #undef REDISPP_WITH_URI */
/* #undef RABBITMQ_C_NEW_INCLUDE_DIR */

// clang-format off
// Library versions
#define RTC_VERSION_NUM \
  (( << 16) | \
   ( << 8) | \
   ( << 0))
// clang-format on
