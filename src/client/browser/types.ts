import type { CloudBrowserFrame } from "@/shared/cloud-browser";

export type RemoteFrame = CloudBrowserFrame & { frameId: number };
export type Point = { x: number; y: number };
