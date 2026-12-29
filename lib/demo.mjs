export function demoSearch(query, page, searchType) {
  const now = Date.now();
  const time = days => new Date(now - days * 86400000).toISOString().slice(0, 10);
  const circle = { circleId: "demo", name: "示例大学", url: "https://example.org/campus-demo" };
  const samples = [
    { feedId: "demo-1", author: "示例同学 A", content: "图书馆最近考试周我去过，二楼阅览区有插座，临时开放时间要看当天门口公告。仅是我的个人经历。", days: 3 },
    { feedId: "demo-2", author: "示例同学 B", content: "上学期图书馆晚上十点闭馆，这学期我没确认，别直接照旧时间去。", days: 190 },
    { feedId: "demo-3", author: "示例同学 C", content: "请问图书馆周末几点开门？有人知道吗？", days: 1 },
  ];
  const items = page === 1 && ["8", "2"].includes(searchType) ? samples.map(sample => ({ ...sample, commentId: "", kind: "动态", avatar: "", highlightedText: sample.content, parentContent: "", score: now - sample.days * 86400000, time: time(sample.days), commentCount: 0, url: `https://example.org/campus-demo/${sample.feedId}` })).filter(item => /图书馆|借书|开放|闭馆|座位|阅览|插座|考试/.test(query) && query !== "不存在") : [];
  const knowledge = [{ id: "demo-guide", school: circle.name, keywords: ["图书馆", "开放时间", "借书"], question: "图书馆开放时间如何确认？", answer: "【示例资料】图书馆各校区开放安排请查看当日公告；考试周与节假日可能临时调整。此条仅用于功能演示，不代表任何真实学校规定。", url: "https://example.org/campus-demo/library", updatedAt: time(7), reviewedAt: time(2), category: "学习服务" }];
  return { circle, items, knowledge, pageInfo: { hasMore: false, totalCount: items.length, pageIndex: page }, tabs: [] };
}
