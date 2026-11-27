/* Compile time configuration
 *
 * This file contains some compiled-in settings.
 * This settings are not part of the configuration file.
 *
 * Author: Steffen Vogel <post@steffenvogel.de>
 * SPDX-FileCopyrightText: 2014-2023 Institute for Automation of Complex Power Systems, RWTH Aachen University
 * SPDX-License-Identifier: Apache-2.0
 *********************************************************************************/

#pragma once

// clang-format off

#define PROJECT_VERSION "1.1.0"
#define PROJECT_NAME "villas-node"
#define PROJECT_HOMEPAGE_URL "https://www.fein-aachen.org/projects/villas-node/"

#define HTTP_USER_AGENT PROJECT_NAME " (" PROJECT_VERSION ")"

// Hard-coded cache line size
#if defined(__x86_64__) || defined(__i386__) || defined(__arm__) || \
    defined(__aarch64__)
#define CACHELINE_SIZE 64
#else
#error "Unsupported architecture"
#endif

// Paths
#define PREFIX "/usr/local"
#define PLUGIN_PATH "/usr/local/share/villas/node/plugins"
#define SYSFS_PATH "/sys"
#define PROCFS_PATH "/proc"

// Width of log output in characters
#define LOG_WIDTH 80
#define LOG_HEIGHT 25

/* #undef LOG_COLOR_DISABLE */

// Library features
/* #undef FMT_LEGACY_OSTREAM_FORMATTER */
/* #undef WITH_GHC_FS */

// clang-format on
