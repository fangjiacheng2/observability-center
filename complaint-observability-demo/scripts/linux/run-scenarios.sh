#!/usr/bin/env bash
# Copyright (c) 2026 Huawei Technologies Co., Ltd.
# All Rights Reserved.
#
# SPDX-License-Identifier: Apache-2.0
#
#    Licensed under the Apache License, Version 2.0 (the "License"); you may
#    not use this file except in compliance with the License. You may obtain
#    a copy of the License at
#
#         http://www.apache.org/licenses/LICENSE-2.0
#
#    Unless required by applicable law or agreed to in writing, software
#    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
#    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
#    License for the specific language governing permissions and limitations
#    under the License.

set -euo pipefail
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
run_id=${1:-benchmark-$(date +%Y%m%d-%H%M%S)}
scenarios=(complaint mobile-fault broadband-assurance ig1501 ig1501b ig1501c ig1502a ig1503a ig1503d ig1504a ig1504b ig1505g ig1521c ig1523a ig1523b ig1523d ig1523e ig1524b ig1525e ig1526a)
for scenario in "${scenarios[@]}"; do
  bash "$script_dir/run-four-jvm.sh" success "$run_id-$scenario" "$scenario"
done
