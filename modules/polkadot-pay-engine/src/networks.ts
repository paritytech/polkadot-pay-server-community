// SPDX-License-Identifier: GPL-3.0-or-later
export interface PeopleNetwork {
  peopleRpcUrl: string;
  coinMaximumAge: number;
}

export const PEOPLE_NETWORKS: Record<string, PeopleNetwork> = {
  "paseo-next-v2": {
    peopleRpcUrl: "wss://paseo-people-next-system-rpc.polkadot.io",
    coinMaximumAge: 16,
  },
};
