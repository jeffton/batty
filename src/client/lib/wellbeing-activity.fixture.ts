import { trackWellbeingActivity } from "./wellbeing-activity";

const timestamps: number[] = [];
const stop = trackWellbeingActivity({
  connected: () => true,
  clockOffset: () => 0,
  send: (at) => timestamps.push(at),
});
Object.assign(window, { activityFixture: { timestamps, stop } });
