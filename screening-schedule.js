export function buildScreeningCron(intervalMinutes, offsetMinutes = 0) {
  const interval = Number(intervalMinutes);
  const offset = Number(offsetMinutes);
  if (!Number.isInteger(interval) || interval < 1 || interval > 60 || 60 % interval !== 0) {
    throw new Error("screeningIntervalMin must be an integer divisor of 60 between 1 and 60");
  }
  if (!Number.isInteger(offset) || offset < 0 || offset >= interval) {
    throw new Error("screeningOffsetMin must be an integer from 0 through screeningIntervalMin - 1");
  }
  const minutes = [];
  for (let minute = offset; minute < 60; minute += interval) minutes.push(minute);
  return `${minutes.join(",")} * * * *`;
}
