export const DISCOVERY_SOURCE_KEYS = [
  "public:sympla",
  "public:ingresse",
  "public:ticket360",
  "public:gandaya",
  "public:zig",
  "public:blacktag",
  "public:articket",
  "public:blackpass",
  "public:mringressos",
  "public:weticket",
] as const;

export type DiscoverySourceKey = typeof DISCOVERY_SOURCE_KEYS[number];

export const DISCOVERY_SOURCE_LABELS: Record<DiscoverySourceKey, string> = {
  "public:sympla": "Sympla",
  "public:ingresse": "Ingresse",
  "public:ticket360": "Ticket360",
  "public:gandaya": "Gandaya",
  "public:zig": "Zig",
  "public:blacktag": "Blacktag",
  "public:articket": "Articket",
  "public:blackpass": "Black Pass",
  "public:mringressos": "MR Ingressos",
  "public:weticket": "WeTicket",
};
