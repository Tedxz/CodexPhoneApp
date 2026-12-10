export function validMessageTime(value?: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value > 0 &&
    Number.isFinite(new Date(value).getTime())
  );
}

const sameDayFormatter = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const sameYearFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const fullDateFormatter = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formatMessageTime(value?: number, now = Date.now()): string {
  if (!validMessageTime(value)) return '时间未知';
  const date = new Date(value);
  const today = new Date(now);
  const sameYear = date.getFullYear() === today.getFullYear();
  const sameDay =
    sameYear && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return (sameDay ? sameDayFormatter : sameYear ? sameYearFormatter : fullDateFormatter).format(
    date,
  );
}
