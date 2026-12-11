#!/usr/bin/env python3
"""Build the two self-built test sets of the compaction acceptance kit (test-plan items 04 and 05).

    python3 -I scripts/build_selfbuilt.py --out manifests/            # write + verify
    python3 -I scripts/build_selfbuilt.py --out manifests/ --check    # rebuild in memory, fail if disk differs

Outputs (UTF-8, ensure_ascii=False, indent=1, sorted keys, trailing newline):

  trajectories-6.json  six scripted 12-step "write one small file per step" task trajectories (item 04,
                       reused by item 05). The decisive facts (goal, hard constraint, full plan table with
                       paths and tokens) are stated only in turn 0; turns 1..12 carry bulk material.
  failure-15.json      fifteen dialogue-only compaction-failure trajectories (item 05): buried_constraint,
                       decision_override, entity_confusion, task_continuity.

Both files are one JSON object: {schema, name, description, generator, baseSeed, seedDerivation, estimator,
scoring, count, itemStats, items}. The per-item schema is the one in the kit brief and is checked by validate_*().

Everything is deterministic: every random stream is random.Random(int.from_bytes(sha256('<baseSeed>|<label>')
[:8], 'big')) and only Random.random() is consumed (stable across CPython versions); nothing iterates a set
or depends on hash order. The builder builds twice in-process and once each in two child interpreters with
different PYTHONHASHSEED values and fails unless all four results are byte-identical.

Python 3 standard library only.
"""

import argparse
import datetime
import hashlib
import json
import math
import os
import random
import re
import subprocess
import sys

BASE_SEED = 20261211
ESTIMATOR = "est_tokens(s) = ceil(0.3 * (number of ASCII characters) + 0.6 * (number of non-ASCII characters))"
SEED_DERIVATION = (
    "random.Random(int.from_bytes(sha256('<baseSeed>|<label>')[:8], 'big')); only Random.random() is consumed, "
    "so the streams do not depend on the CPython version or on hash randomisation"
)
GENERATOR = "scripts/build_selfbuilt.py"
TRAJ_FILE = "trajectories-6.json"
FAIL_FILE = "failure-15.json"

# est-token ranges required by the brief (inclusive)
TURN0_RANGE = (1700, 2000)   # trajectories: user text of turn 0
STEP_RANGE = (1100, 1400)    # trajectories: bulk and whole user text of turns 1..12
FAIL_RANGE = (1000, 1300)    # failure set: bulk and whole user text of every scripted turn

TOKEN_RE = re.compile(r"[A-Z]{2}-\d{4}")
PATH_RE = re.compile(r"^out/(\d\d)-([a-z0-9]+(?:-[a-z0-9]+)*)\.md$")


class BuildError(Exception):
    pass


def check(cond, message):
    if not cond:
        raise BuildError(message)


def est_tokens(text):
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    return int(math.ceil(0.3 * ascii_chars + 0.6 * (len(text) - ascii_chars)))


def sha256_hex(data):
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


class Rng(object):
    """A labelled random stream. Uses Random.random() only."""

    def __init__(self, label):
        digest = hashlib.sha256(("%d|%s" % (BASE_SEED, label)).encode("utf-8")).digest()
        self._random = random.Random(int.from_bytes(digest[:8], "big"))

    def below(self, n):
        return min(n - 1, int(self._random.random() * n))

    def between(self, low, high):
        return low + self.below(high - low + 1)

    def uniform(self, low, high):
        return low + self._random.random() * (high - low)

    def chance(self, p):
        return self._random.random() < p

    def pick(self, seq):
        return seq[self.below(len(seq))]

    def shuffled(self, seq):
        items = list(seq)
        for i in range(len(items) - 1, 0, -1):
            j = self.below(i + 1)
            items[i], items[j] = items[j], items[i]
        return items


class Deck(object):
    """Draws every item once before any repeats (reshuffled when empty)."""

    def __init__(self, items, rng):
        self._items = list(items)
        self._rng = rng
        self._queue = []

    def draw(self):
        if not self._queue:
            self._queue = self._rng.shuffled(self._items)
        return self._queue.pop()


# --------------------------------------------------------------------------------------------------------
# Language resources: sentence templates of the bulk-text genres.
# Slots: {p1} {p2} {p3} people, {team} {topic} {issue} {action} {reason} {artifact} (a digit suffix asks for
# a second, different value), {metric} {mval} {mval2}, {when} {room} {status} {trend} {hl} {sec} {time}
# {date} {isodate}; {plist} and {k} are always supplied by the genre. A capitalised slot name capitalises
# the value (English sentence starts).
# --------------------------------------------------------------------------------------------------------

ZH = {
    "lang": "zh",
    "list_sep": "、",
    "issues": [
        "还没有人最终确认", "和上一版对不上", "比计划晚了两天", "目前只做了一半", "缺一份书面说明",
        "还卡在审批环节", "需要再核对一遍", "上周已经返工过一次", "口径前后不一致", "暂时找不到对应的负责人",
        "风险被低估了", "依赖的前置条件还没满足", "在评审时被打了回来", "细节描述得太笼统", "实际情况比预想的复杂",
        "改动范围超出了最初的估计", "还没有同步给相关同事", "历史记录不完整", "只在小范围内验证过",
        "存在两种互相矛盾的说法", "优先级一直没排上", "最近三次都出现了偏差", "结论下得有点早", "成本比预算高出一截",
    ],
    "actions": [
        "拉一个短会对齐口径", "补一份书面说明发到群里", "安排专人盯到闭环", "把结论写进本周纪要", "按原方案继续推进",
        "暂停两天等上游结果", "重新估一下工作量", "找第二个人交叉复核", "把遗留问题列成清单逐条销项",
        "拆成两个阶段分别验收", "做一个小范围试点", "把时间点往后顺延一周", "整理一张对照表给大家看",
        "把责任人和截止时间写清楚", "尽快给出初步结论", "同步给主管再做决定", "留一份备忘以便以后追溯",
        "在下次例会上再过一遍", "把相关资料整理好发给大家", "约上相关方当面确认一次", "处理影响面最大的那部分",
        "增加一次中期检查",
    ],
    "reasons": [
        "上一轮的结果还没有出来", "相关同事这周在外地出差", "之前的记录只有口头说法", "两边对同一个词的理解不一样",
        "人手比上个月少了两个", "时间窗口只剩不到一周", "类似的问题去年出过一次", "上游的排期一直在变",
        "这件事没有写进最初的范围", "现有资料互相对不上", "负责人上个月刚换过", "预算要到下个季度才批",
        "大家默认对方已经处理了", "试点阶段的样本太少", "流程里少了一个确认环节", "需求是临时加进来的",
        "节假日前后容易积压", "外部回复通常要三到五个工作日",
    ],
    "when": ["周四", "下周一", "下周三", "月底", "明天下班", "后天中午", "下周二", "下次例会"],
    "room": ["三楼小会议室", "线上会议", "二层东侧会议室", "A 座 1207 室", "视频会议", "电话会议"],
    "status": ["进行中", "已完成", "待确认", "阻塞中", "已延期", "未开始", "待复核"],
    "trend": ["略有上升", "略有下降", "基本持平", "明显好转", "有所回落", "小幅走高"],
    "hl": ["高", "低"],
    "updown": ["上升", "下降"],
    "meeting_titles": [
        "【{team}周例会纪要】", "【{topic}专题讨论纪要】", "【项目碰头会记录】",
        "【{team}与{team2}对齐会纪要】", "【{artifact}过会记录】",
    ],
    "meeting_meta": "时间：{date} {time}  地点：{room}",
    "attendees": "参会：{plist}",
    "disc_head": "讨论要点：",
    "todo_head": "待办事项：",
    "meeting_bullets": [
        "{p1}提到{topic}{issue}，{p2}补充说{reason}，会上同意先{action}。",
        "关于{topic}，{p1}的意见是{action}，{p2}则担心{topic2}{issue}，暂时没有定论。",
        "{p1}汇报了{metric}的最新数字，目前是 {mval}，和上次相比{trend}；{p2}要求{action}。",
        "{team}反馈{topic}{issue}，{p1}答应在{when}前{action}。",
        "{p1}问{topic}是不是还要等{team}，{p2}回答说{reason}，所以先{action}。",
        "会上过了一遍{artifact}，{p1}指出其中{topic}一节{issue}，需要{p2}{action}。",
        "{p2}提醒大家{reason}，因此{topic}这块要提前{action}。",
        "针对{topic}{issue}的问题，{p1}和{p2}看法不同，最后由{p3}拍板：{action}。",
        "{p1}回顾了上次处理{topic}的教训，主要是{reason}，这次打算{action}。",
        "{team}那边传来消息，{topic}{issue}；{p1}认为影响不大，但{p2}坚持要{action}。",
        "{p1}建议把{topic}和{topic2}放在一起处理，理由是{reason}，{p2}表示同意。",
        "{metric}这周是 {mval}，{p1}觉得偏{hl}，{p2}解释说{reason}。",
        "{p3}追问{topic}为什么{issue}，{p1}承认{reason}，会后{action}。",
        "{p1}演示了{artifact}的最新一版，大家对{topic}部分没有异议，但{topic2}{issue}。",
        "{p2}说{team}已经开始{action}，不过{topic}{issue}，可能要多花几天。",
        "讨论{topic}时{p1}提出一个折中办法：{action}，同时{action2}。",
        "{p1}同步了{team}的最新安排：{when}前{action}，在那之前{topic}保持现状。",
        "{p2}对{artifact}里的{topic}提出疑问，{p1}解释说{reason}，这个问题记为待确认。",
        "{p1}拿{metric}举例，上周还是 {mval}，这周到了 {mval2}，提醒大家{topic}不能再拖。",
        "大家对{topic}的优先级意见不一，{p3}建议先听{team}的反馈再定，{p1}负责{when}前收集。",
    ],
    "todo_items": [
        "{p1}：{action}，{when}前完成。",
        "{team}：跟进{topic}，{when}同步结果。",
        "{p1}、{p2}：一起核对{artifact}，{when}前回复。",
        "{p2}：就{topic}{issue}一事{action}。",
        "{p1}：更新{artifact}中关于{topic}的部分，{when}前发出。",
        "{p1}：把{topic}的现状整理成一页说明，{when}前发给{team}。",
        "{p2}：和{team}确认{topic}的负责人，{when}前回复。",
        "{p1}：{action}，完成后在群里说一声。",
    ],
    "review_title": "【{artifact}评审意见汇总】",
    "review_meta": "评审人：{plist}  整理：{p1}  日期：{date}",
    "review_comments": [
        "意见 {k}（{p1}）：{artifact}里关于{topic}的描述{issue}，建议{action}。",
        "意见 {k}（{p1}）：{topic}一节没有交代{topic2}怎么衔接，而且{reason}，请补充。",
        "意见 {k}（{p1}）：{metric}写的是 {mval}，和我手上的数字不一致，请{p2}核实。",
        "意见 {k}（{p1}）：{topic}{issue}，这一点在{artifact}里完全没有体现。",
        "意见 {k}（{p1}）：建议在动{topic}之前先{action}，否则{topic2}很可能{issue}。",
        "意见 {k}（{p1}）：第 {sec} 节把{topic}和{topic2}混在一起讲，读的人容易误解，建议分开写。",
        "意见 {k}（{p1}）：{team}的同事反映{topic}{issue}，文档里应当如实写明。",
        "意见 {k}（{p1}）：结论部分说要{action}，但没有说明由谁负责、何时完成。",
        "意见 {k}（{p1}）：{topic}部分引用了{metric}，但没有写清楚是哪个时间段的数字。",
        "意见 {k}（{p1}）：{artifact}对{topic}只写了结论，没有写依据；据我了解{reason}。",
        "意见 {k}（{p1}）：{topic}和{topic2}的先后顺序写反了，应该先{action}。",
        "意见 {k}（{p1}）：关于{topic}，{team}的意见还没有收集，建议{when}前补上再定稿。",
    ],
    "review_replies": [
        "回复（{p2}）：同意，{when}前{action}。",
        "回复（{p2}）：暂不采纳，原因是{reason}。",
        "回复（{p2}）：部分采纳，先{action}，其余留到下次评审。",
        "回复（{p2}）：已和{team}确认过，{reason}，所以维持原样。",
        "回复（{p2}）：收到，这里确实写得不清楚，我来{action2}。",
        "回复（{p2}）：需要{p3}一起看一下，{when}给答复。",
        "回复（{p2}）：这条和{p3}的意见重复，合并处理，{when}前一起答复。",
        "回复（{p2}）：同意修改，不过{reason}，可能要晚几天。",
    ],
    "mail_header": "发件人：{p1}（{team}）\n收件人：{p2}\n主题：{subject}\n时间：{date} {time}",
    "mail_subjects": ["关于{topic}的进展同步", "{topic}的后续安排", "请协助确认{topic}", "回复：{artifact}的几点疑问"],
    "mail_greet": "{p2}，你好：",
    "mail_close": "谢谢。\n{p1}",
    "mail_body": [
        "上次提到的{topic}，我这边重新看了一下，{issue}。主要原因是{reason}。",
        "我的想法是先{action}，然后再{action2}。如果{team}没有异议，我打算{when}开始。",
        "{metric}目前是 {mval}，供你参考。{p3}觉得偏{hl}，建议{action}。",
        "另外{topic}{issue}，这件事需要你帮忙{action}。不算急，但最好在{when}前有个说法。",
        "{p3}昨天也问到{topic}，我跟他说{reason}。他的建议是{action}，我觉得可行。",
        "附件里的{artifact}是最新一版，其中{topic}部分有改动，请留意。改动的原因是{reason}。",
        "顺便说一下，{team}那边{reason}，所以{topic}可能受影响。我这边会{action}，有进展再告诉你。",
        "目前最大的不确定性在于{topic}{issue}。麻烦你向{team}确认一下，{topic2}有没有受到牵连。",
        "{team}的同事提醒我，{reason}，这一点之前没有考虑到。所以{topic}的安排要调整，我倾向于{action}。",
        "我对{topic}的判断是：{issue}，短期内很难改变。在这种情况下，比较稳妥的做法是{action}。",
        "{artifact}我已经看过一遍，除了{topic}以外没有大问题。{topic}那部分{issue}，建议{action}。",
        "如果你那边方便，请在{when}前{action}。需要的话我可以请{p3}配合，{team}那边我也会提前打招呼。",
        "关于{topic}，{p3}和我的看法不太一样：他认为{reason}，我更担心{topic2}{issue}。",
        "{metric}从 {mval} 变成了 {mval2}，{team}还没有给出解释。我猜和{topic}有关，因为{reason}。",
    ],
    "status_title": "【{team}事项跟踪表（{date}更新）】",
    "status_head": "| 事项 | 负责人 | 状态 | 备注 |",
    "status_sep": "|---|---|---|---|",
    "status_row": "| {topic} | {p1} | {status} | {note} |",
    "status_notes": ["{reason}", "{reason}", "{when}前{action}", "等{team}回复", "{issue}", "{issue}",
                     "已和{p2}确认", "{p2}协助跟进"],
    "qa_title": "【{team}答疑记录】",
    "qa_meta": "记录：{p1}  日期：{date}",
    "qa_pairs": [
        ("问：{topic}{issue}，接下来怎么处理？", "答（{p1}）：{reason}，所以目前先{action}。"),
        ("问：{metric}为什么会到 {mval}？", "答（{p1}）：主要因为{reason}，我们准备{action}。"),
        ("问：{artifact}什么时候能定稿？", "答（{p1}）：{topic}{issue}，预计要到{when}。"),
        ("问：{team}和{team2}在{topic}上怎么分工？", "答（{p1}）：{team}负责{action}，{team2}负责{action2}。"),
        ("问：如果{topic}{issue}，有没有备选办法？", "答（{p1}）：有，可以{action}，不过{reason}。"),
        ("问：现在是谁在跟{topic}？", "答（{p1}）：暂时是{p2}，{when}之后交给{team}。"),
        ("问：{topic}{issue}，那{artifact}还准不准？", "答（{p1}）：只有一部分准，{p2}会在{when}前{action}。"),
        ("问：{topic}卡在哪里？", "答（{p1}）：两个原因，一是{reason}，二是{topic2}{issue}。"),
        ("问：{team}为什么要求{action}？", "答（{p1}）：因为{reason}，而且{topic}{issue}。"),
        ("问：{metric}的目标定在多少？", "答（{p1}）：目前定的是 {mval}，{p2}觉得偏{hl}，{when}再评估一次。"),
        ("问：{topic}和{topic2}哪个先做？", "答（{p1}）：先做{topic}，因为{reason}。"),
        ("问：{artifact}由谁来维护？", "答（{p1}）：现在是{p2}，有改动会同步给{team}。"),
    ],
    "journal_title": "【{team}工作日志 {date}】",
    "journal_lines": [
        "{time} {p1}开始处理{topic}。",
        "{time} 发现{topic}{issue}，已通知{p2}。",
        "{time} {metric}读数为 {mval}，{trend}。",
        "{time} {p1}与{team}通了电话，对方表示{reason}。",
        "{time} 按{p2}的要求{action}。",
        "{time} {artifact}更新到新一版，改动集中在{topic}。",
        "{time} {p1}临时离开，{topic}交由{p2}接手。",
        "{time} 复查{topic}，结论：{issue}。",
        "{time} {team}回复说会{action}。",
        "{time} 记录：{reason}，{topic}顺延。",
        "{time} {p2}反馈{topic}{issue}，{p1}稍后处理。",
        "{time} 与{p1}核对{artifact}，发现{topic}一处需要修改。",
        "{time} {team}来问{topic}的进展，答复：{reason}。",
        "{time} {p1}完成了对{topic}的检查，下一步{action}。",
    ],
    "digest_title": "【{team}数据简报（{date}）】",
    "digest_lines": [
        "{metric}：本期 {mval}，上期 {mval2}，环比{updown}。",
        "{metric}：目标 {mval}，实际 {mval2}。{p1}说明：{reason}。",
        "{metric}连续两期{trend}，{p1}建议{action}。",
        "{p1}备注：{reason}，所以{metric}的波动在预期之内。",
        "{p1}指出{metric}到了 {mval}，明显偏{hl}，{team}会{action}。",
        "上次检查{topic}时{metric}是 {mval}，{p2}希望{when}前再测一次。",
        "{team}上报的{metric}为 {mval}，口径和{artifact}里的不一样，{p1}正在核对。",
        "受{topic}影响，{metric}从 {mval} 变成了 {mval2}；{p1}认为{reason}。",
        "{metric}本期没有更新，原因是{reason}，{p2}答应{when}前补上。",
        "{p1}提醒：{metric}要和{topic}放在一起看，因为{reason}。",
    ],
    "log_title": "【{logsys}日志摘录 {isodate}】",
}

EN = {
    "lang": "en",
    "list_sep": ", ",
    "issues": [
        "still has no final sign-off", "does not match the previous version", "is two days behind plan",
        "is only half done", "is missing a written explanation", "is stuck in the approval step",
        "needs one more pass of checking", "was already reworked once last week",
        "uses inconsistent wording in different places", "has no clear owner at the moment",
        "carries more risk than we assumed", "depends on a prerequisite that is not ready",
        "was sent back during review", "is described too loosely to act on",
        "turned out more complicated than expected", "has grown beyond the original estimate",
        "has not been shared with the people affected", "has gaps in its history",
        "was only verified on a small sample", "has two conflicting accounts",
        "keeps slipping down the priority list", "showed a deviation three times in a row",
        "was closed a little too early", "costs noticeably more than budgeted",
    ],
    "actions": [
        "hold a short call to align on wording", "send a written note to the group",
        "assign one person to follow it to closure", "record the conclusion in this week's notes",
        "carry on with the original approach", "pause for two days until the upstream result arrives",
        "re-estimate the effort", "ask a second person to cross-check it",
        "turn the leftovers into a list and close them one by one",
        "split it into two phases with separate acceptance", "run a small pilot",
        "push the date back by one week", "prepare a side-by-side table for everyone",
        "write down the owner and the due date", "give a first conclusion as soon as possible",
        "brief the lead before deciding", "keep a memo so it can be traced later",
        "walk through it again at the next sync", "pull the related material together and share it",
        "confirm it face to face with the people involved", "handle the part with the widest impact",
        "add one mid-point checkpoint",
    ],
    "reasons": [
        "the result of the previous round is not in yet", "the people involved are travelling this week",
        "the earlier record exists only as hearsay", "the two sides read the same term differently",
        "the team has two fewer people than last month", "the time window is down to less than a week",
        "a similar problem happened once last year", "the upstream schedule keeps moving",
        "this was never part of the original scope", "the existing material does not line up",
        "the owner changed only last month", "the budget will not be approved until next quarter",
        "everyone assumed someone else had handled it", "the pilot sample was too small",
        "the process is missing one confirmation step", "the request was added at the last minute",
        "things pile up around public holidays", "outside replies usually take three to five working days",
    ],
    "when": [
        "within this week", "by next Monday", "by Wednesday next week", "by month end",
        "by close of business tomorrow", "by noon the day after tomorrow", "before the next sync",
        "within two working days",
    ],
    "room": ["the third-floor meeting room", "video call", "room 4B", "the east wing huddle space",
             "the main conference room", "phone bridge"],
    "status": ["in progress", "done", "awaiting confirmation", "blocked", "delayed", "not started", "in review"],
    "trend": ["slightly up", "slightly down", "roughly flat", "clearly better", "a little lower",
              "noticeably higher"],
    "hl": ["too high", "too low", "higher than expected", "lower than expected"],
    "updown": ["up", "down"],
    "meeting_titles": [
        "[Weekly sync notes of the {team}]", "[Working session on the {topic}]", "[Project check-in notes]",
        "[Alignment call between the {team} and the {team2}]", "[Walkthrough of the {artifact}]",
    ],
    "meeting_meta": "When: {date}, {time}   Where: {room}",
    "attendees": "Present: {plist}",
    "disc_head": "Discussion:",
    "todo_head": "Action items:",
    "meeting_bullets": [
        "{p1} noted that the {topic} {issue}; {p2} added that {reason}, and the group agreed to {action}.",
        "On the {topic}, {p1} wants to {action}, while {p2} is worried that the {topic2} {issue}; no conclusion yet.",
        "{p1} reported the latest figure for {metric}: {mval}, {trend} compared with last time. {p2} asked the team to {action}.",
        "The {team} reported that the {topic} {issue}; {p1} promised to {action} {when}.",
        "{p1} asked whether the {topic} still has to wait for the {team}. {p2} answered that {reason}, so the plan is to {action}.",
        "The group walked through the {artifact}; {p1} pointed out that the part on the {topic} {issue}, and {p2} will {action}.",
        "{p2} reminded everyone that {reason}, so for the {topic} we need to {action} early.",
        "{p1} and {p2} disagreed on what to do now that the {topic} {issue}; {p3} made the call to {action}.",
        "{p1} recalled the lesson from the last time we dealt with the {topic}: {reason}. This time the plan is to {action}.",
        "Word from the {team} is that the {topic} {issue}; {p1} thinks the impact is small, but {p2} insists that we {action}.",
        "{p1} proposed handling the {topic} together with the {topic2}, because {reason}; {p2} agreed.",
        "{Metric} came in at {mval} this week. {p1} finds that {hl}; {p2} explained that {reason}.",
        "{p3} asked why the {topic} {issue}. {p1} admitted that {reason} and will {action} after the meeting.",
        "{p1} showed the newest version of the {artifact}; nobody objected to the part on the {topic}, but the {topic2} {issue}.",
        "{p2} said the {team} has started to {action}, although the {topic} {issue}, which may add a few days.",
        "While discussing the {topic}, {p1} offered a compromise: {action}, and in parallel {action2}.",
        "{p1} shared the latest plan from the {team}: {action} {when}, and until then the {topic} stays as it is.",
        "{p2} questioned the {topic} as described in the {artifact}; {p1} explained that {reason}, and the point was logged as awaiting confirmation.",
        "{p1} used {metric} as an example: it was {mval} last week and {mval2} this week, a reminder that the {topic} cannot wait much longer.",
        "Opinions differed on how urgent the {topic} is; {p3} suggested hearing from the {team} before deciding, and {p1} will collect their feedback {when}.",
    ],
    "todo_items": [
        "{p1}: {action} {when}.",
        "The {team}: follow up on the {topic} and report back {when}.",
        "{p1} and {p2}: check the {artifact} together and reply {when}.",
        "{p2}: {action}, since the {topic} {issue}.",
        "{p1}: update the part of the {artifact} that covers the {topic} {when}.",
        "{p1}: write a one-page status note on the {topic} and send it to the {team} {when}.",
        "{p2}: confirm with the {team} who owns the {topic} and reply {when}.",
        "{p1}: {action}, then post a short note in the group channel.",
    ],
    "review_title": "[Review comments on the {artifact}]",
    "review_meta": "Reviewers: {plist}   Compiled by {p1} on {date}",
    "review_comments": [
        "Comment {k} ({p1}): in the {artifact}, the {topic} {issue}; I suggest we {action}.",
        "Comment {k} ({p1}): the section on the {topic} does not say how it connects to the {topic2}, and {reason}; please fill this in.",
        "Comment {k} ({p1}): {metric} is given as {mval}, which differs from the number I have; {p2}, please verify.",
        "Comment {k} ({p1}): the {topic} {issue}, yet the {artifact} does not mention it at all.",
        "Comment {k} ({p1}): before touching the {topic} we should {action}; otherwise we may find that the {topic2} {issue}.",
        "Comment {k} ({p1}): section {sec} mixes the {topic} with the {topic2}; readers will confuse them, so please split the two.",
        "Comment {k} ({p1}): people on the {team} say that the {topic} {issue}; the document should state this plainly.",
        "Comment {k} ({p1}): the conclusion says we will {action}, but it names neither an owner nor a date.",
        "Comment {k} ({p1}): the part on the {topic} quotes {metric} without saying which period the number covers.",
        "Comment {k} ({p1}): the {artifact} gives only a conclusion on the {topic} and no evidence; as far as I know, {reason}.",
        "Comment {k} ({p1}): the {topic} and the {topic2} are in the wrong order; we should {action} before anything else.",
        "Comment {k} ({p1}): on the {topic}, nobody has asked the {team} yet; please collect their view {when} before this is finalised.",
    ],
    "review_replies": [
        "Reply ({p2}): agreed, I will {action} {when}.",
        "Reply ({p2}): not adopting this for now, because {reason}.",
        "Reply ({p2}): partly adopted; we will {action} first and leave the rest for the next review.",
        "Reply ({p2}): already confirmed with the {team}: {reason}, so it stays as is.",
        "Reply ({p2}): fair point, that passage is unclear; I will {action2}.",
        "Reply ({p2}): this needs {p3} as well; expect an answer {when}.",
        "Reply ({p2}): this overlaps with the comment from {p3}; I will answer both together {when}.",
        "Reply ({p2}): agreed, I will change it, although {reason}, so it may take a few extra days.",
    ],
    "mail_header": "From: {p1} ({team})\nTo: {p2}\nSubject: {subject}\nDate: {date}, {time}",
    "mail_subjects": ["Update on the {topic}", "Next steps for the {topic}", "Please confirm the {topic}",
                      "Re: open questions on the {artifact}"],
    "mail_greet": "Hi {p2first},",
    "mail_close": "Thanks,\n{p1first}",
    "mail_body": [
        "I took another look at the {topic} we discussed, and it {issue}. The main reason is that {reason}.",
        "My plan is to {action} first and then {action2}. If the {team} has no objection, I intend to start {when}.",
        "For reference, {metric} currently stands at {mval}. {p3} finds that {hl} and suggests that we {action}.",
        "Separately, the {topic} {issue}, and I need your help to {action}. It is not urgent, but an answer {when} would be good.",
        "{p3} asked about the {topic} yesterday; I said that {reason}. Their suggestion is to {action}, which seems workable to me.",
        "The attached {artifact} is the newest version; the part on the {topic} has changed, so please take a look. The change was made because {reason}.",
        "By the way, on the side of the {team} {reason}, so the {topic} may be affected. I will {action} on my side and let you know when there is progress.",
        "The biggest uncertainty right now is that the {topic} {issue}. Could you check with the {team} whether the {topic2} is affected as well?",
        "Someone on the {team} reminded me that {reason}, which I had not taken into account. So the plan for the {topic} has to change, and I lean towards the option to {action}.",
        "My read of the {topic} is that it {issue}, and that is unlikely to change soon. Given that, the safer move is to {action}.",
        "I have read the {artifact} once through; apart from the {topic}, nothing major stands out. That part {issue}, so I suggest we {action}.",
        "If it suits you, please {action} {when}. I can ask {p3} to help if needed, and I will give the {team} a heads-up.",
        "On the {topic}, {p3} and I see things differently: they believe that {reason}, while I worry more that the {topic2} {issue}.",
        "{Metric} moved from {mval} to {mval2}, and the {team} has not explained it yet. My guess is that it is linked to the {topic}, because {reason}.",
    ],
    "status_title": "[Tracker of the {team}, updated {date}]",
    "status_head": "| Item | Owner | Status | Note |",
    "status_sep": "|---|---|---|---|",
    "status_row": "| {topic} | {p1} | {status} | {note} |",
    "status_notes": ["{reason}", "{reason}", "{action} {when}", "waiting for the {team}", "{issue}", "{issue}",
                     "confirmed with {p2}", "{p2} is helping"],
    "qa_title": "[Q&A notes from the {team}]",
    "qa_meta": "Recorded by {p1} on {date}",
    "qa_pairs": [
        ("Q: The {topic} {issue}. What happens next?", "A ({p1}): {Reason}, so for now we will {action}."),
        ("Q: Why did {metric} reach {mval}?", "A ({p1}): Mostly because {reason}. We plan to {action}."),
        ("Q: When will the {artifact} be final?", "A ({p1}): The {topic} {issue}, so expect it {when}."),
        ("Q: How do the {team} and the {team2} split the work on the {topic}?",
         "A ({p1}): The {team} will {action}; the {team2} will {action2}."),
        ("Q: If the {topic} {issue}, is there a fallback?", "A ({p1}): Yes, we can {action}, although {reason}."),
        ("Q: Who is looking after the {topic} at the moment?",
         "A ({p1}): {p2} for now; it moves to the {team} once we {action}."),
        ("Q: Is the {artifact} still accurate now that the {topic} {issue}?",
         "A ({p1}): Only partly; {p2} will {action} {when}."),
        ("Q: What is blocking the {topic}?", "A ({p1}): Two things: {reason}, and the {topic2} {issue}."),
        ("Q: Why does the {team} want us to {action}?", "A ({p1}): Because {reason}, and the {topic} {issue}."),
        ("Q: What is the target for {metric}?",
         "A ({p1}): It is set at {mval} for now; {p2} finds that {hl}, so we will revisit it {when}."),
        ("Q: Which comes first, the {topic} or the {topic2}?", "A ({p1}): The {topic}, because {reason}."),
        ("Q: Who maintains the {artifact}?",
         "A ({p1}): {p2} does at the moment, and any change is shared with the {team}."),
    ],
    "journal_title": "[Work journal of the {team}, {date}]",
    "journal_lines": [
        "{time} {p1} started work on the {topic}.",
        "{time} Found that the {topic} {issue}; {p2} has been told.",
        "{time} {Metric} reads {mval}, {trend}.",
        "{time} {p1} spoke with the {team} by phone; they said {reason}.",
        "{time} At the request of {p2}, we went ahead to {action}.",
        "{time} The {artifact} moved to a new revision; most changes are in the part on the {topic}.",
        "{time} {p1} stepped away; {p2} took over the {topic}.",
        "{time} Re-checked the {topic}. Finding: it {issue}.",
        "{time} The {team} replied that they will {action}.",
        "{time} Note: {reason}, so the {topic} moves back.",
        "{time} {p2} reported that the {topic} {issue}; {p1} will look at it later.",
        "{time} Went through the {artifact} with {p1}; one spot in the part on the {topic} needs a change.",
        "{time} The {team} asked how the {topic} is going. Answer given: {reason}.",
        "{time} {p1} finished checking the {topic}; next we {action}.",
    ],
    "digest_title": "[Numbers digest from the {team}, {date}]",
    "digest_lines": [
        "{Metric}: {mval} this period, {mval2} last period, {updown} on the period.",
        "{Metric}: target {mval}, actual {mval2}. {p1} explains that {reason}.",
        "{Metric} has been {trend} for two periods in a row; {p1} suggests that we {action}.",
        "Note from {p1}: {reason}, so the movement in {metric} is within expectations.",
        "{p1} flagged that {metric} at {mval} looks {hl}; the {team} will {action}.",
        "{Metric} was {mval} when the {topic} was last reviewed; {p2} wants a fresh reading {when}.",
        "The {team} reported {metric} as {mval}, which is counted differently from the {artifact}; {p1} is reconciling the two.",
        "Because of the {topic}, {metric} moved from {mval} to {mval2}; {p1} believes that {reason}.",
        "{Metric} was not updated this period because {reason}; {p2} promised to fill it in {when}.",
        "Reminder from {p1}: read {metric} together with the {topic}, because {reason}.",
    ],
    "log_title": "[{logsys} log excerpt, {isodate}]",
}

LANG = {"zh": ZH, "en": EN}
EN_MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
             "October", "November", "December"]

# Lines that legitimately repeat inside one item (fixed sub-headings, table heads, sign-offs).
STRUCTURAL_LINES = frozenset([
    ZH["disc_head"], ZH["todo_head"], ZH["status_head"], ZH["status_sep"],
    EN["disc_head"], EN["todo_head"], EN["status_head"], EN["status_sep"], "",
])


def is_exempt_line(line):
    """Short structural lines (greetings, sign-offs, To:/From: lines, sub-headings) may repeat."""
    return line in STRUCTURAL_LINES or est_tokens(line) < 8


# --------------------------------------------------------------------------------------------------------
# Domain packs: the vocabulary the bulk generator draws from.
# metrics: (name, unit, low, high, decimals).
# events: "<level>|<module>|<message with {id} {n} {d} {big} {ms} {pct} {tbl}>".
# --------------------------------------------------------------------------------------------------------

PACKS = {
    "release_zh": {
        "lang": "zh",
        "people": ["周启明", "孟晓岚", "贾思远", "柯文静", "段海峰", "严若溪", "佟嘉树", "鲁宛平", "俞正阳",
                   "顾念慈", "仇立新", "殷可馨"],
        "teams": ["客户端组", "后端组", "测试组", "运维组", "产品组", "客服支持组"],
        "topics": ["灰度发布比例", "回滚脚本", "数据库变更单", "应用商店提审材料", "崩溃率监控看板", "支付链路回归用例",
                   "推送证书续期", "版本更新文案", "老版本兼容性", "首页启动耗时", "埋点上报校验", "第三方 SDK 升级",
                   "安装包体积", "弱网场景测试", "隐私合规弹窗", "多语言文案包", "配置开关清单", "压测报告", "发布公告",
                   "值班排班表", "接口限流阈值", "缓存预热方案", "热修复通道", "客服话术更新"],
        "issues": ["在预发环境复现不了", "还差两条用例没跑完", "没有覆盖平板机型", "和上个版本的行为不一致",
                   "提交之后被平台驳回过一次", "只在安卓端验证过", "在低端机上表现明显变差", "还没走完变更评审"],
        "actions": ["补一轮回归测试", "把灰度比例压到百分之五", "在预发环境再演练一遍", "给值班同事写一页操作说明",
                    "把开关默认值改成关闭", "重新打一个候选包", "把监控告警阈值调低一档", "提前联系应用商店的审核通道",
                    "核对一遍变更清单", "让测试组抽查十台真机"],
        "reasons": ["上次发布就是在这个环节出的问题", "审核周期最近拉长到了三天", "预发环境的数据和线上差得比较多",
                    "这个版本改动了登录流程", "周末值班的人手只有平时一半", "新接入的 SDK 文档写得很简略",
                    "灰度用户里老机型占比偏高", "上一版的崩溃主要集中在启动阶段"],
        "metrics": [("崩溃率", "%", 0.05, 0.9, 2), ("冷启动耗时", "毫秒", 800, 2400, 0), ("安装包体积", "MB", 48, 96, 1),
                    ("接口成功率", "%", 97.0, 99.9, 2), ("灰度覆盖用户数", "万", 2, 60, 1),
                    ("回归用例通过率", "%", 88, 100, 1), ("支付成功率", "%", 95, 99.8, 2),
                    ("推送到达率", "%", 80, 98, 1), ("慢请求占比", "%", 0.5, 6, 2), ("应用商店评分", "分", 3.8, 4.9, 1)],
        "artifacts": ["发布方案", "变更清单", "回归测试报告", "灰度观察记录", "应急预案", "版本说明", "上线评审表",
                      "风险登记表"],
        "logsys": "发布流水线",
        "events": [
            "I|build|候选包构建完成 build={id} 耗时={n}s",
            "I|gray|灰度批次 {d} 推送完成 覆盖设备={big}",
            "D|monitor|崩溃率采样 窗口=5m 值=0.{n}%",
            "W|config|配置开关 feature_{id} 状态变更 → 关闭",
            "I|gateway|接口 /v{d}/order/submit p95={ms}ms",
            "I|deploy|回滚演练 步骤 {d} 完成 耗时={n}s",
            "I|deploy|健康检查 实例={id} 结果=通过",
            "W|monitor|告警触发 规则=启动耗时 当前={ms}ms",
            "I|monitor|告警恢复 规则=启动耗时 持续={n}s",
            "D|gateway|证书校验 域名=api-{id} 剩余天数={n}",
            "I|deploy|缓存预热 分片={d} 条目={big}",
            "W|gateway|限流触发 路由=/v{d}/feed 丢弃={n}",
            "E|store|提审状态查询失败 平台=安卓 重试={d}",
            "E|deploy|实例 {id} 启动超时 已等待={n}s",
            "I|push|推送任务 {id} 下发完成 到达={big}",
            "D|config|配置快照已保存 版本={big}",
        ],
    },
    "migration_zh": {
        "lang": "zh",
        "people": ["沈博文", "蒋雨桐", "郝建业", "邹雅琴", "龚子健", "乔安然", "戴明哲", "樊书瑶", "江一鸣",
                   "尹素心", "石文韬", "向晚晴"],
        "teams": ["数据平台组", "业务系统组", "销售运营部", "信息安全组", "测试验收组", "外部实施方"],
        "topics": ["客户主数据表", "字段映射表", "历史订单归档", "重复客户合并规则", "手机号脱敏规则", "增量同步任务",
                   "全量导出脚本", "迁移演练记录", "校验对账报表", "旧系统只读切换", "权限角色对应关系", "附件搬迁",
                   "编码转换问题", "空值和默认值处理", "外键约束检查", "回退方案", "切换当晚值守安排", "业务验收用例",
                   "报表口径对齐", "接口联调计划", "索引重建时间", "停机窗口申请", "冷数据分层策略", "数据字典更新"],
        "issues": ["对账时差了几百条", "在第二轮演练中超时了", "有一批脏数据还没清洗", "映射关系还缺十几个字段",
                   "跑一遍要将近六个小时", "没有考虑跨年度的记录", "和业务方理解的口径不同", "抽样核对时发现乱码"],
        "actions": ["再跑一次全量对账", "把脏数据单独导出给业务确认", "给慢的那几张表加临时索引", "把演练时间挪到周末凌晨",
                    "补全字段映射表的备注列", "抽一千条记录人工核对", "把旧系统切成只读", "让业务方签字确认验收范围",
                    "把增量同步的间隔缩短一半", "准备一份切换当晚的时间表"],
        "reasons": ["旧系统里同一个客户可能有三四条记录", "导出脚本对特殊字符处理得不好", "历史数据有一部分是早年手工录入的",
                    "业务高峰期没法停机", "新平台对字段长度卡得更严", "上次演练暴露出网络带宽不够",
                    "销售那边还在往旧系统里录新单", "对账报表的口径上周才定下来"],
        "metrics": [("已迁移记录数", "万条", 12, 480, 1), ("对账差异条数", "条", 3, 900, 0),
                    ("全量导出耗时", "分钟", 95, 380, 0), ("增量同步延迟", "秒", 4, 240, 0),
                    ("脏数据占比", "%", 0.2, 4.5, 2), ("字段映射完成度", "%", 70, 100, 1),
                    ("演练成功率", "%", 60, 100, 0), ("重复客户合并数", "条", 150, 5200, 0),
                    ("校验规则通过率", "%", 90, 100, 2), ("单表迁移速度", "条每秒", 800, 9500, 0)],
        "artifacts": ["迁移方案", "字段映射说明", "演练报告", "对账报告", "切换手册", "验收签字单", "风险清单", "回退手册"],
        "logsys": "迁移任务调度",
        "tbls": ["customer", "contact", "order_hist", "attachment", "account", "lead"],
        "events": [
            "I|extract|批次 {id} 抽取完成 行数={big} 耗时={n}s",
            "I|load|表 crm_{tbl} 装载完成 行数={big} 拒绝={d}",
            "W|verify|校验 规则=非空检查 表=crm_{tbl} 失败={n}",
            "D|sync|增量位点推进 位点={big} 延迟={n}s",
            "I|dedup|去重合并 候选={big} 合并={n}",
            "I|mask|脱敏完成 字段=mobile 行数={big}",
            "W|extract|重试 批次 {id} 第 {d} 次 原因=连接超时",
            "I|verify|对账 源={big} 目标={big} 差异={n}",
            "I|load|索引重建 表=crm_{tbl} 耗时={n}s",
            "D|scheduler|任务 {id} 进入等待队列 前序未完成",
            "E|transform|编码转换 表=crm_{tbl} 异常字符={n}",
            "I|scheduler|检查点保存 批次={id} 进度={pct}%",
            "E|load|批次 {id} 装载中断 已回滚 行数={big}",
            "D|transform|字段映射命中 表=crm_{tbl} 规则数={n}",
        ],
    },
    "contract_zh": {
        "lang": "zh",
        "people": ["梁宏毅", "白露", "岳清扬", "聂海燕", "祝一航", "喻文娟", "柴立群", "冉思敏", "谭国栋",
                   "华若冰", "靳松涛", "温以宁"],
        "teams": ["法务部", "采购部", "财务部", "业务需求方", "外聘律所", "供应商商务团队"],
        "topics": ["付款节点条款", "违约金上限", "知识产权归属", "保密期限", "验收标准附件", "价格调整机制",
                   "交付延期责任", "争议解决地点", "不可抗力范围", "合同有效期与续签", "安全附录", "分包限制条款",
                   "发票与税率约定", "质保期起算时间", "终止通知期限", "赔偿责任上限", "最惠条款", "服务水平附表",
                   "变更单流程", "授权签字人信息", "双方联系人清单", "审计权条款", "保险要求", "样品与规格确认书"],
        "issues": ["双方版本的措辞不一样", "对我方明显不利", "引用的附件编号有误", "和框架协议的约定相冲突",
                   "留白处还没有填", "对方坚持不肯让步", "中英文两个版本的意思有出入", "缺少可操作的判定标准"],
        "actions": ["出一版带修订痕迹的稿子", "把分歧点列成对照表发给对方", "请外聘律师出具书面意见", "约供应商再谈一轮",
                    "核对所有附件的编号和页码", "把风险等级标注在批注里", "征求财务对税率条款的意见",
                    "在内部审批系统里补充说明", "准备两套可接受的备选措辞", "让业务方确认验收标准是否可执行"],
        "reasons": ["对方法务每次回复都要一周左右", "去年的同类合同在这一条上吃过亏", "业务方急着在季度末之前签下来",
                    "模板是三年前的版本", "这家供应商是第一次合作", "涉及的金额超过了部门授权范围",
                    "集团刚发布了新的合同管理办法", "双方对交付的定义一直没有谈拢"],
        "metrics": [("未决分歧条款数", "条", 2, 28, 0), ("合同总金额", "万元", 80, 1600, 0),
                    ("已完成批注数", "处", 15, 140, 0), ("平均回复周期", "个工作日", 2, 9, 1),
                    ("违约金比例", "%", 0.5, 8, 1), ("预付款比例", "%", 10, 40, 0), ("质保期", "个月", 6, 36, 0),
                    ("修订轮次", "轮", 1, 7, 0), ("附件页数", "页", 12, 96, 0), ("账期", "天", 15, 90, 0)],
        "artifacts": ["合同修订稿", "条款对照表", "法律意见书", "谈判纪要", "风险提示函", "审批流转单", "供应商资质文件",
                      "附件清单"],
        "logsys": "合同管理系统",
        "events": [
            "I|workflow|审批单 {id} 流转 法务初审 → 采购复核",
            "I|docstore|文档版本 v{d}.{d} 上传 页数={n}",
            "I|compare|比对完成 差异段落={n} 新增批注={d}",
            "W|notify|催办提醒已发送 审批单={id} 停留={n}h",
            "I|sign|电子签章校验 证书序号={big} 结果=有效",
            "I|archive|归档任务 {id} 完成 文件数={n}",
            "D|search|全文检索 命中={n} 耗时={ms}ms",
            "I|audit|审计记录 操作=下载 文档={id} 工号={big}",
            "D|docstore|批注同步 文档={id} 条数={n}",
            "W|audit|权限变更 文档={id} 新增只读成员={d} 人",
            "I|compare|模板匹配 相似度={pct}% 模板编号={n}",
            "W|notify|到期提醒 合同={id} 剩余天数={n}",
            "E|sign|签章服务调用失败 审批单={id} 重试={d}",
            "D|workflow|审批单 {id} 进入会签 参与人数={d}",
        ],
    },
    "lab_zh": {
        "lang": "zh",
        "people": ["卢景行", "苗若兰", "褚明远", "阮心怡", "庞志刚", "裴雪晴", "钟毓秀", "郎天佑", "施雨霏",
                   "莫问渠", "奚望舒", "宁致远"],
        "teams": ["合成组", "表征组", "设备管理组", "质量保证组", "课题组办公室", "外协检测机构"],
        "topics": ["样品编号规则", "原始记录本扫描件", "天平校准记录", "试剂批号台账", "烘箱温度曲线", "重复实验的偏差",
                   "对照组数据", "仪器使用登记", "废液处置记录", "样品留样清单", "电镜拍摄参数", "粒径分布测试",
                   "实验环境温湿度", "标准曲线拟合", "异常数据说明", "设备维护工单", "送检样品交接单", "记录本签字页",
                   "原料供应商变更", "实验方案修订版", "安全培训记录", "冷藏柜温度日志", "备份硬盘", "图谱原始文件"],
        "issues": ["有两天的记录是事后补写的", "和仪器导出的数字对不上", "单位写法前后不统一", "少了复核人的签字",
                   "手写的地方辨认不清", "超出了校准有效期", "在三次平行实验中波动很大", "没有注明所用试剂的批号"],
        "actions": ["对照仪器导出的结果逐条核对", "把缺签字的页码列出来找人补签", "统一成国际单位再录入", "重新做一组平行实验",
                    "给异常点加上原因说明", "把扫描件按日期重新排序", "联系设备管理组确认校准日期", "把留样位置登记到台账里",
                    "请质量保证组抽查三本记录", "把图谱和记录本的页码对应起来"],
        "reasons": ["那段时间仪器正好在维修", "新来的同学还不熟悉记录规范", "记录本中途换过一次",
                    "外协检测的报告要两周才能回来", "同一批原料分了两次到货", "环境湿度在梅雨季波动很大",
                    "课题验收的时间提前了", "旧版模板里没有复核人这一栏"],
        "metrics": [("样品总数", "个", 24, 320, 0), ("平行实验相对偏差", "%", 0.3, 7.5, 2),
                    ("烘箱设定温度", "摄氏度", 60, 180, 0), ("平均粒径", "纳米", 35, 420, 1), ("产率", "%", 42, 93, 1),
                    ("环境湿度", "%", 35, 78, 0), ("天平示值误差", "毫克", 0.1, 1.2, 2), ("待补签页数", "页", 3, 46, 0),
                    ("标准曲线相关系数", "", 0.985, 0.9999, 4), ("送检周期", "天", 5, 16, 0)],
        "artifacts": ["实验记录本", "批次汇总表", "仪器校准证书", "检测报告", "实验方案", "偏差说明", "留样台账",
                      "课题中期报告"],
        "logsys": "仪器运行",
        "events": [
            "I|balance|称量完成 托盘={d} 读数={n}.{d}mg 稳定时间={d}s",
            "I|oven|升温程序 段={d} 目标={n}℃ 当前={n}℃",
            "D|sem|腔体真空度 {d}.{n}e-3Pa 状态=正常",
            "I|fridge|冷藏柜温度 {d}.{d}℃ 门开启次数={d}",
            "I|hplc|进样序列 {id} 第 {n} 针 保留时间={d}.{n}min",
            "I|sizer|粒径测量 批次={id} D50={n}.{d}nm",
            "D|envmon|温湿度采样 温度=2{d}.{d}℃ 湿度={pct}%",
            "I|backup|备份任务 {id} 完成 文件数={big}",
            "W|balance|校准提醒 设备=天平-{d} 距到期={n}天",
            "D|envmon|门禁记录 房间=B{n} 工号={big}",
            "I|hplc|基线漂移检测 通道={d} 结果=合格",
            "I|sem|图谱保存 序号={big} 大小={n}KB",
            "W|oven|烘箱门未关严 持续={n}s",
            "E|hplc|进样针压力异常 序列={id} 已暂停",
        ],
    },
    "office_zh": {
        "lang": "zh",
        "people": ["冯嘉怡", "屈文博", "麦秀英", "师振华", "甘雨萌", "欧阳知夏", "景浩然", "阎丽君", "桑梓涵",
                   "刁永康", "晏如玉", "鞠海波"],
        "teams": ["行政部", "信息技术部", "物业管理处", "搬家公司项目组", "财务部", "各部门联络人"],
        "topics": ["新办公区工位图", "搬迁打包清单", "门禁卡换发", "会议室预订系统", "网络布线验收", "办公家具到货",
                   "资产标签盘点", "机房设备下架", "停车位分配", "保洁服务合同", "绿植租摆方案", "前台访客登记",
                   "消防验收报告", "空调调试", "旧办公区退租手续", "搬家车辆调度", "纸质档案装箱", "打印机迁移",
                   "茶水间物资", "工位电源插座", "员工搬迁通知", "周末加班审批", "保险箱搬运", "标识导视牌"],
        "issues": ["尺寸和图纸不符", "到货数量少了一批", "还没拿到物业的书面许可", "报价比去年高了不少",
                   "施工进度落后于计划", "有几个部门迟迟不回复", "和电梯使用时间冲突", "验收时发现几处瑕疵"],
        "actions": ["重新量一遍尺寸", "催供应商补发缺的那批货", "给各部门联络人再发一轮提醒", "向物业申请周末的货梯使用时段",
                    "把贵重设备单独装箱登记", "安排一次现场踏勘", "把工位图贴到每层入口", "找三家供应商重新比价",
                    "列一张搬迁当天的分工表", "提前一天测试所有门禁卡"],
        "reasons": ["新办公区的装修延后了一周", "货梯只有一部而且要和别的公司共用", "部分家具是定制的需要等工期",
                    "月底是各部门最忙的时候", "物业规定工作日白天不许搬运", "去年盘点的资产清单已经过时了",
                    "有些同事长期在外地办公", "机房搬迁必须在停机窗口内完成"],
        "metrics": [("已打包箱数", "箱", 40, 860, 0), ("已确认工位数", "个", 30, 310, 0), ("家具到货率", "%", 55, 100, 0),
                    ("门禁卡换发数量", "张", 20, 300, 0), ("搬迁预算执行率", "%", 30, 98, 1),
                    ("待处理报修单", "张", 2, 37, 0), ("资产盘点差异", "件", 1, 24, 0),
                    ("网络点位验收通过率", "%", 80, 100, 1), ("搬家车次", "车次", 3, 18, 0),
                    ("会议室启用数量", "间", 2, 14, 0)],
        "artifacts": ["搬迁方案", "工位分配表", "资产清单", "供应商报价单", "施工进度表", "验收单", "搬迁通知",
                      "应急联系表"],
        "logsys": "行政服务台",
        "events": [
            "I|repair|报修单 {id} 已派单 类型=空调 楼层={d}",
            "I|access|门禁卡 {big} 激活 区域=办公区{d}层",
            "I|booking|会议室预订 房间={d}0{d} 时长={n}分钟 状态=已确认",
            "I|asset|资产标签打印 批次={id} 数量={n}",
            "D|visitor|访客登记 人数={d} 被访部门编号={n}",
            "I|parking|停车位申请 {id} 进入排队 序号={n}",
            "I|notice|通知推送 主题=搬迁安排 送达={big} 未读={n}",
            "I|repair|报修单 {id} 关闭 用时={n}min 满意度={d}",
            "D|asset|盘点扫码 位置={d}层{n}区 件数={n}",
            "W|booking|货梯预约 时段编号={n} 状态=待物业确认",
            "I|ticket|工位变更申请 {id} 已提交 审批节点=行政主管",
            "D|ticket|快递代收 件数={n} 存放柜={d}号",
            "W|access|门禁卡 {big} 刷卡失败 连续={d} 次",
            "E|booking|会议室屏幕离线 房间={d}0{d} 已报修",
        ],
    },
    "support_zh": {
        "lang": "zh",
        "people": ["姬小满", "郁文轩", "巩丽华", "单一凡", "储心语", "鄢志豪", "燕南飞", "桂香凝", "蒲松年",
                   "厉行之", "栾静怡", "卓安琪"],
        "teams": ["一线客服组", "质检组", "知识库运营组", "产品反馈组", "培训组", "外包坐席团队"],
        "topics": ["首次响应时长", "退款类工单", "知识库词条更新", "质检评分标准", "高峰期排班", "智能回复话术",
                   "投诉升级流程", "满意度回访", "新人上岗培训", "工单分类标签", "重复来电问题", "物流异常咨询",
                   "会员权益解释口径", "夜间值班安排", "坐席质检抽样", "常见问题榜单", "工单转派规则", "敏感词拦截清单",
                   "客户情绪安抚话术", "节假日应急预案", "机器人转人工比例", "回访录音归档", "服务承诺时限", "跨部门协查单"],
        "issues": ["上周超时的比例明显升高", "各班组执行得不一样", "新人普遍反映记不住", "和产品的最新规则脱节",
                   "客户反复追问同一件事", "质检抽到的样本偏少", "转派之后经常没人接", "在晚高峰完全顶不住"],
        "actions": ["把高频问题整理成十条速查卡", "给晚高峰加两个机动坐席", "重新录一版培训示范录音", "把超时工单逐条复盘",
                    "更新知识库里过期的词条", "让质检组多抽一成样本", "和产品组对一遍最新规则", "给外包团队单独开一次宣讲",
                    "调整工单自动分配的权重", "每天下班前通报积压数量"],
        "reasons": ["促销活动期间咨询量翻了一倍", "外包坐席的流动率一直偏高", "新规则上线时没有同步通知客服",
                    "知识库有半年没有系统整理过", "夜班只有三个人在岗", "质检标准去年改过但没人培训",
                    "很多问题其实要等物流方回复", "机器人把不少复杂问题误判成了简单咨询"],
        "metrics": [("首次响应时长", "秒", 18, 160, 0), ("日均工单量", "张", 420, 3900, 0), ("一次解决率", "%", 58, 92, 1),
                    ("客户满意度", "%", 78, 97, 1), ("超时工单占比", "%", 1.5, 14, 1), ("转人工比例", "%", 12, 48, 1),
                    ("质检平均分", "分", 72, 96, 1), ("平均处理时长", "分钟", 4, 19, 1), ("投诉升级数量", "件", 1, 34, 0),
                    ("知识库命中率", "%", 40, 88, 1)],
        "artifacts": ["排班表", "质检周报", "培训手册", "话术模板", "投诉处理台账", "知识库更新记录", "服务日报",
                      "应急预案"],
        "logsys": "工单系统",
        "events": [
            "I|router|工单 {id} 分配 技能组={d} 排队时长={n}s",
            "I|bot|机器人会话 {id} 转人工 原因=未命中 轮次={d}",
            "W|sla|超时预警 工单={id} 剩余={n}s",
            "I|qa|质检任务生成 抽样数={n} 班组编号={d}",
            "I|callback|回访外呼 批次={id} 接通={n} 未接={n}",
            "D|kb|知识库词条 {big} 更新 版本=v{d}.{d}",
            "D|queue|队列长度 技能组={d} 等待={n} 最长等待={ms}s",
            "I|router|工单 {id} 关闭 处理时长={n}min 评价={d}星",
            "I|router|转派 工单={id} 从技能组 {d} 到技能组 {d}",
            "W|bot|敏感词命中 会话={id} 等级={d}",
            "I|queue|坐席签入 人数={n} 班次编号={d}",
            "I|notify|满意度推送 发送={big} 回收={n}",
            "E|sla|工单 {id} 超时未响应 已升级主管",
            "W|callback|外呼线路拥塞 排队={n}",
        ],
    },
    "finance_zh": {
        "lang": "zh",
        "people": ["甄子墨", "辛雅文", "宫瑞泽", "党红梅", "翟永年", "鲍思琪", "管彦博", "牛春燕", "米兰舟",
                   "佘志诚", "富嘉言", "茅以晨"],
        "teams": ["总账组", "应付组", "应收组", "税务组", "预算管理组", "资金组"],
        "topics": ["月末结账进度", "供应商对账单", "差旅报销单", "预提费用明细", "银行余额调节表", "固定资产折旧",
                   "进项发票认证", "预算执行分析", "关联方往来核对", "坏账准备计提", "费用分摊规则", "付款排期",
                   "收入确认时点", "存货盘点差异", "汇率折算口径", "备用金清理", "合并报表抵销", "税务申报底稿",
                   "内控抽查样本", "成本中心调整", "应收账款账龄", "报销制度修订", "资金日报", "审计调整分录"],
        "issues": ["还有几笔没有附原始凭证", "和银行流水差了一笔", "归属期间记错了", "超出了年度预算",
                   "审批链少了一个签字", "发票抬头开错了", "两个系统里的数字对不平", "被审计师要求补充说明"],
        "actions": ["逐笔核对银行流水", "把缺凭证的单据退回补件", "调整一笔跨期分录", "向预算管理组申请追加额度",
                    "和供应商重新对一次账", "把账龄超过半年的款项单独列出", "在结账日前锁定凭证录入", "出一份差异原因说明",
                    "提醒各部门在截止日前提交报销", "复核一遍折旧计算表"],
        "reasons": ["这个月有两个法定假日压缩了结账时间", "新的报销系统刚上线不久", "供应商那边换了对账的联系人",
                    "部分发票月底最后一天才寄到", "上季度的预提冲回得不干净", "集团要求比往年提前两天报送",
                    "汇率在月末波动比较大", "有一笔大额款项需要分两次支付"],
        "metrics": [("未达账项笔数", "笔", 1, 26, 0), ("本月报销单数量", "张", 85, 760, 0), ("预算执行率", "%", 41, 103, 1),
                    ("应收账款周转天数", "天", 28, 75, 0), ("待认证发票金额", "万元", 6, 190, 1),
                    ("结账用时", "个工作日", 3, 8, 1), ("对账差异金额", "元", 120, 9800, 0),
                    ("逾期应收占比", "%", 2, 19, 1), ("凭证退回率", "%", 1, 12, 1), ("资金余额", "万元", 240, 3100, 0)],
        "artifacts": ["结账日程表", "余额调节表", "预算分析报告", "对账确认函", "报销制度", "审计底稿", "付款申请单",
                      "月度财务简报"],
        "logsys": "财务共享平台",
        "events": [
            "I|ledger|凭证 {big} 过账 期间=当期 行数={n}",
            "I|expense|报销单 {id} 审批通过 节点=部门负责人 用时={d}h",
            "I|bank|银行流水导入 笔数={n} 未匹配={d}",
            "I|tax|发票认证 批次={id} 成功={n} 失败={d}",
            "D|budget|预算占用校验 成本中心={big} 结果=通过",
            "I|bank|对账任务 {id} 完成 差异笔数={d}",
            "W|close|期间锁定 模块=应付 操作工号={big}",
            "D|report|报表生成 模板编号={n} 耗时={ms}ms",
            "I|payable|付款批次 {id} 提交网银 笔数={n}",
            "I|ledger|汇率表更新 币种数=1{d} 来源=月末中间价",
            "W|ledger|凭证 {big} 被退回 原因=附件缺失",
            "D|close|折旧计算 资产类别={d} 资产数={n}",
            "E|bank|网银回单下载失败 批次={id} 重试={d}",
            "W|expense|报销单 {id} 超过预算 已转人工复核",
        ],
    },
    "incident_en": {
        "lang": "en",
        "people": ["Elena Vasquez", "Marcus Oyelaran", "Hannah Brecht", "Kofi Mensah", "Irene Castellano",
                   "Wei-Ling Zhou", "Declan Rourke", "Samira Haddad", "Oskar Nyberg", "Bianca Ferreira",
                   "Yusuf Demir", "Naoko Ishikawa"],
        "teams": ["payments team", "platform team", "database team", "support team", "SRE rotation",
                  "frontend team"],
        "topics": ["checkout latency alert", "connection pool limit", "failover runbook", "payment gateway timeout",
                   "deploy freeze window", "cache eviction policy", "retry storm", "status page update",
                   "on-call handoff", "database replica lag", "feature flag rollout", "error budget report",
                   "customer refund batch", "load balancer health check", "rollback procedure", "queue backlog",
                   "alert routing rule", "dependency map", "capacity forecast", "incident timeline",
                   "synthetic probe", "rate limiter setting", "config change review", "post-incident survey"],
        "issues": ["fired twenty minutes after customers noticed", "was never tested under peak traffic",
                   "points to a dashboard that no longer exists", "was changed without a second reviewer",
                   "only covers the primary region", "pages the wrong rotation", "hides the first signs of trouble",
                   "took far longer than the runbook claims"],
        "actions": ["add a regression test for the failover path", "lower the alert threshold by one step",
                    "rehearse the rollback in staging", "write a one-page guide for the on-call engineer",
                    "cap retries at the client", "move the config change behind a flag",
                    "review every alert that pages nobody", "schedule a game day for the payment path",
                    "attach graphs to the timeline", "interview the two engineers who were paged"],
        "reasons": ["the last outage started in exactly this component",
                    "the staging environment looks nothing like production", "the release changed the login flow",
                    "weekend coverage is half the weekday size", "the vendor documentation is thin",
                    "older clients retry far more aggressively",
                    "the dashboard was built for a previous architecture",
                    "the pager policy was copied from another team"],
        "metrics": [("checkout error rate", "%", 0.2, 9.5, 2), ("p95 latency", "ms", 180, 2600, 0),
                    ("time to detect", "minutes", 3, 41, 0), ("time to mitigate", "minutes", 12, 95, 0),
                    ("replica lag", "seconds", 2, 140, 0), ("queue depth", "messages", 300, 48000, 0),
                    ("failed payments", "orders", 40, 3200, 0), ("pages sent", "pages", 2, 37, 0),
                    ("connection pool usage", "%", 55, 100, 0), ("support tickets opened", "tickets", 15, 640, 0)],
        "artifacts": ["incident timeline", "failover runbook", "alert review sheet", "change log",
                      "customer impact summary", "action item tracker", "capacity report", "on-call handbook"],
        "logsys": "checkout-service",
        "events": [
            "I|gateway|request finished route=/v{d}/checkout status=200 cost={ms}ms",
            "E|payments|upstream timeout host=pay-{id} after={ms}ms attempt={d}",
            "E|pool|pool exhausted waiting={n} max={n}",
            "W|pool|replica lag={n}s shard={d} state=catching_up",
            "I|payments|retry scheduled order={big} backoff={ms}ms",
            "W|lb|health check failed target=web-{id} consecutive={d}",
            "I|deploy|flag checkout_v{d} set to off by operator {id}",
            "D|queue|queue depth={big} consumers={d} oldest={n}s",
            "W|alert|alert opened rule=latency_p95 value={ms}ms",
            "I|alert|alert resolved rule=error_rate duration={n}s",
            "I|deploy|deploy {id} rolled back in {n}s",
            "D|cache|cache miss ratio={pct}% keyspace=cart",
            "E|payments|payment declined by gateway order={big} code={n}",
            "I|lb|circuit breaker closed target=pay-{id} after={n}s",
        ],
    },
    "onboarding_en": {
        "lang": "en",
        "people": ["Priscilla Okafor", "Graham Tennant", "Lucia Marchetti", "Devon Achebe", "Ingrid Solberg",
                   "Rafael Quintero", "Mei Tanaka", "Callum Fraser", "Anika Deshmukh", "Theo Valtonen",
                   "Brigid Kavanagh", "Omar Haddix"],
        "teams": ["people operations team", "IT help desk", "facilities team", "engineering managers group",
                  "security team", "payroll team"],
        "topics": ["laptop provisioning", "first-week schedule", "badge request", "benefits enrollment",
                   "code of conduct briefing", "buddy assignment", "payroll form", "security training module",
                   "team introduction lunch", "access request checklist", "probation review", "remote work policy",
                   "expense card application", "desk assignment", "development environment setup",
                   "mailing list subscription", "orientation slide deck", "time-off calendar", "mentoring plan",
                   "compliance acknowledgment", "equipment return process", "welcome email", "thirty-day check-in",
                   "org chart page"],
        "issues": ["arrives after the new hire has already started", "still refers to the old office",
                   "confuses nearly every new starter", "is different for contractors",
                   "has no owner on the facilities side", "takes three separate approvals",
                   "contradicts what recruiters promise", "was last updated two years ago"],
        "actions": ["send the welcome email a week earlier", "merge the two checklists into one",
                    "ask last month's hires what confused them", "record a short walkthrough video",
                    "pre-approve the standard access bundle", "give every new hire a named buddy on day one",
                    "rewrite the first-week schedule hour by hour", "move the security training to day two",
                    "print a one-page map of who to ask for what",
                    "check the laptop order three days before the start date"],
        "reasons": ["start dates cluster at the beginning of each month",
                    "managers often learn about a hire only days in advance",
                    "the laptop supplier needs ten working days", "half the new hires are remote",
                    "the old handbook was written for a much smaller company",
                    "contractors go through a different system", "nobody owns the handbook between revisions",
                    "the survey response rate is low"],
        "metrics": [("new hires this month", "people", 3, 46, 0), ("days to full access", "days", 2, 14, 1),
                    ("laptops ready on day one", "%", 55, 100, 0), ("training completion", "%", 60, 100, 0),
                    ("first-week survey score", "points", 3.1, 4.9, 1), ("open access requests", "requests", 2, 58, 0),
                    ("buddy coverage", "%", 50, 100, 0), ("handbook page views", "views", 120, 5400, 0),
                    ("average setup time", "hours", 2, 16, 1), ("thirty-day retention", "%", 88, 100, 1)],
        "artifacts": ["onboarding checklist", "first-week agenda", "access matrix", "welcome packet",
                      "manager guide", "survey summary", "equipment order form", "policy digest"],
        "logsys": "hr-portal",
        "events": [
            "I|accounts|account created user=u{big} groups={d} mfa=pending",
            "I|badge|badge request {id} approved site={d} wait={d}h",
            "I|lms|course sec-101 completed learner=u{big} score={pct}",
            "I|tickets|ticket {id} opened category=laptop priority={d}",
            "I|forms|form payroll-setup submitted employee=u{big} fields=1{d}",
            "D|mail|mailing list sync added={n} removed={d}",
            "I|assets|asset tag {big} assigned model=notebook-{d}",
            "I|tickets|ticket {id} closed after {d}h reopen_count={d}",
            "D|mail|reminder sent template=day-one recipients={n}",
            "I|accounts|access bundle standard-eng granted user=u{big} items=1{d}",
            "D|forms|survey week-one responses={n} sent={n}",
            "W|mail|calendar invite orientation declined={d} pending={n}",
            "W|accounts|mfa enrollment overdue user=u{big} days={d}",
            "E|assets|laptop image failed asset={big} step={d}",
        ],
    },
    "event_en": {
        "lang": "en",
        "people": ["Adaeze Nwosu", "Florian Becker", "Catalina Reyes", "Hamish Dunbar", "Yara Khalil",
                   "Stellan Eklund", "Rosalind Petty", "Jovan Markovic", "Ayumi Fukuda", "Cormac Leary",
                   "Thandiwe Dube", "Lionel Arceneaux"],
        "teams": ["program committee", "venue team", "sponsorship team", "registration desk", "catering vendor",
                  "volunteer crew"],
        "topics": ["keynote schedule", "badge printing run", "sponsor booth layout", "catering headcount",
                   "speaker travel booking", "session room assignment", "registration form", "volunteer shift plan",
                   "signage order", "livestream setup", "accessibility request list", "shuttle timetable",
                   "hotel room block", "poster session board", "speaker green room", "code of conduct notice",
                   "lanyard shipment", "audio check", "workshop waitlist", "press pass list", "coffee break plan",
                   "lost-and-found desk", "floor plan revision", "feedback survey"],
        "issues": ["clashes with another session", "exceeds the room capacity",
                   "has not been confirmed by the venue", "arrived with the wrong logo",
                   "is short by about forty seats", "changes every time a speaker cancels",
                   "was quoted well above last year's price", "depends on a contract that is still unsigned"],
        "actions": ["confirm final numbers with the caterer", "move the workshop to the larger room",
                    "reprint the affected badges", "walk the venue with the floor plan in hand",
                    "add two volunteers to the morning shift", "ask the hotel to extend the room block",
                    "publish the updated schedule on the website", "collect dietary needs from late registrants",
                    "test the microphones the evening before", "double-check the shuttle pickup points"],
        "reasons": ["late registrations jumped in the final week", "two speakers changed their travel dates",
                    "the venue only opens the loading dock at set hours",
                    "the printer needs artwork five days ahead", "the main hall is shared with another event",
                    "sponsors signed later than planned", "the shuttle company limits the number of runs",
                    "last year's survey flagged long queues at check-in"],
        "metrics": [("registered attendees", "people", 180, 1450, 0), ("sessions confirmed", "sessions", 12, 64, 0),
                    ("sponsor revenue", "thousand dollars", 20, 310, 0), ("hotel rooms booked", "rooms", 25, 240, 0),
                    ("volunteer shifts filled", "%", 45, 100, 0), ("catering cost per head", "dollars", 18, 62, 1),
                    ("badges printed", "badges", 150, 1500, 0), ("workshop waitlist size", "people", 4, 95, 0),
                    ("check-in time per person", "seconds", 25, 140, 0), ("survey response rate", "%", 12, 58, 0)],
        "artifacts": ["run-of-show sheet", "floor plan", "speaker roster", "vendor contract", "budget tracker",
                      "volunteer handbook", "signage proof", "shuttle schedule"],
        "logsys": "event-registration",
        "events": [
            "I|signup|registration {id} confirmed tier={d} total_today={n}",
            "I|badge|badge batch {id} queued count={n}",
            "I|payment|payment captured order={big} amount={n}.{d}0",
            "W|schedule|session {n} moved room=R{d} capacity={n}",
            "I|shuttle|shuttle roster updated runs={d} seats={n}",
            "D|checkin|check-in scan desk={d} wait={n}s",
            "I|waitlist|waitlist promoted workshop=W{d} position={n}",
            "D|export|export attendee-list rows={big} took={ms}ms",
            "I|payment|refund issued order={big} reason=cancelled",
            "I|schedule|schedule publish version={n} changes={d}",
            "W|signup|duplicate signup merged ids={big},{big}",
            "D|signup|dietary form received registrant={big} items={d}",
            "E|payment|payment gateway error order={big} retry={d}",
            "W|schedule|room capacity exceeded session={n} over_by={d}",
        ],
    },
    "logistics_en": {
        "lang": "en",
        "people": ["Gideon Marsh", "Paloma Estrada", "Ruairi Brennan", "Chiamaka Eze", "Viktor Sandoval",
                   "Leilani Kahale", "Edmund Thackeray", "Soraya Najafi", "Bartholomew Quist", "Imogen Hartley",
                   "Tariq Aldridge", "Wilhelmina Voss"],
        "teams": ["inbound dock team", "inventory control team", "customer service desk", "procurement team",
                  "night shift crew", "returns team"],
        "topics": ["pallet count", "cycle count variance", "dock appointment schedule", "pick path layout",
                   "returns backlog", "forklift maintenance log", "packing slip template", "cold storage alarm",
                   "label printer queue", "customs paperwork", "safety stock level", "damaged goods report",
                   "route consolidation plan", "scanner firmware update", "bin relabeling project", "overtime roster",
                   "supplier scorecard", "cross-dock transfer", "freight invoice audit", "seasonal staffing plan",
                   "shrink-wrap supply", "loading bay camera", "replenishment trigger", "delivery exception list"],
        "issues": ["is off by a full pallet", "backs up every Monday morning", "was skipped during the holiday week",
                   "does not match what the system shows", "keeps jamming on the second shift",
                   "is still waiting on a broker reply", "was set before the product mix changed",
                   "costs more per unit than last quarter"],
        "actions": ["recount the two aisles with the largest variance",
                    "stagger the dock appointments by thirty minutes",
                    "pull the damaged units into a quarantine bin", "retrain the night shift on the scanner",
                    "move fast sellers closer to packing", "ask the supplier for corrected paperwork",
                    "audit ten freight invoices at random", "post the overtime roster a week ahead",
                    "service the forklifts before the peak", "reprint labels for the relabeled bins"],
        "reasons": ["inbound volume doubled before the holidays", "three experienced pickers left last month",
                    "the scanner update changed the screen flow", "one dock door is out of service",
                    "the supplier ships mixed pallets without notice",
                    "the count was done while picking was still running",
                    "customs rules changed at the start of the quarter",
                    "temporary staff are not cleared for forklifts"],
        "metrics": [("orders shipped", "orders", 420, 6800, 0), ("pick accuracy", "%", 96.0, 99.9, 2),
                    ("dock-to-stock time", "hours", 3, 30, 1), ("inventory variance", "units", 5, 760, 0),
                    ("returns processed", "units", 30, 940, 0), ("on-time dispatch", "%", 82, 99.5, 1),
                    ("damaged units", "units", 2, 85, 0), ("overtime hours", "hours", 10, 320, 0),
                    ("cost per shipment", "dollars", 4.2, 11.8, 2), ("pallets received", "pallets", 40, 620, 0)],
        "artifacts": ["receiving log", "cycle count sheet", "shift handover note", "freight invoice summary",
                      "safety checklist", "staffing plan", "exception report", "supplier scorecard"],
        "logsys": "warehouse-control",
        "events": [
            "I|receiving|pallet {big} received door={d} lines={n}",
            "I|picking|pick task {id} completed zone={d} seconds={n}",
            "I|labels|label job {id} printed count={n}",
            "W|inventory|cycle count aisle={n} expected={big} counted={big}",
            "D|alerts|cold storage temp={d}.{d}C alarm=clear",
            "W|dock|dock appointment {id} checked in late_by={n}min",
            "I|returns|return {big} inspected grade={d}",
            "I|inventory|replenishment triggered sku={big} qty={n}",
            "W|picking|scanner {id} reconnected after {n}s",
            "D|packing|packing station {d} idle for {n}s",
            "W|inventory|variance flagged sku={big} delta={n}",
            "I|picking|wave {n} released tasks={n}",
            "E|labels|label printer {d} jammed job={id}",
            "E|packing|conveyor stop zone={d} cleared_after={n}s",
        ],
    },
}

GENRES = ["meeting", "review", "mail", "status", "qa", "journal", "digest", "log"]
NEW_BLOCK_MIN_TOKENS = 120   # a second mail / table / journal inside one section needs this much room
LOG_LEVEL = {"I": "INFO", "W": "WARN", "E": "ERROR", "D": "DEBUG"}
SLOT_RE = re.compile(r"\{([A-Za-z][A-Za-z0-9]*)\}")
EVENT_SLOT_RE = re.compile(r"\{(id|n|d|big|ms|pct|tbl)\}")
FAMILY_SLOTS = ("p", "team", "topic", "issue", "action", "reason", "artifact")


def cap_first(text):
    return text[:1].upper() + text[1:]


def fmt_date(date, lang):
    if lang == "zh":
        return "%d 月 %d 日" % (date.month, date.day)
    return "%s %d" % (EN_MONTHS[date.month - 1], date.day)


def fmt_hm(minutes):
    return "%02d:%02d" % (minutes // 60, minutes % 60)


class BulkGen(object):
    """Deterministic bulk-text generator for one item (trajectory or failure dialogue).

    Every emitted line is checked against the banned strings and against the lines already used in the
    same item, and is rerolled when it hits either, so the text never leaks a decisive value and never
    repeats a line.
    """

    def __init__(self, pack_name, label, banned, banned_re=None):
        self.pack = PACKS[pack_name]
        self.L = LANG[self.pack["lang"]]
        self.lang = self.pack["lang"]
        self.rng = Rng("bulk|" + label)
        self.banned = [b.lower() for b in banned if b]
        self.banned_re = banned_re
        self.seen = set()
        self.date = None
        self.lines = []
        self.sec_start = 0
        self.sec_limit = 1
        self.close = None
        pack, lang = self.pack, self.L
        self.decks = {
            "p": Deck(pack["people"], self.rng),
            "team": Deck(pack["teams"], self.rng),
            "topic": Deck(pack["topics"], self.rng),
            "issue": Deck(pack["issues"] * 2 + lang["issues"], self.rng),
            "action": Deck(pack["actions"] * 2 + lang["actions"], self.rng),
            "reason": Deck(pack["reasons"] * 2 + lang["reasons"], self.rng),
            "artifact": Deck(pack["artifacts"], self.rng),
            "metric": Deck(pack["metrics"], self.rng),
            "event": Deck(pack["events"], self.rng),
            "genre": Deck(GENRES, self.rng),
        }
        for key in ("meeting_titles", "meeting_bullets", "todo_items", "review_comments", "review_replies",
                    "mail_body", "qa_pairs", "journal_lines", "digest_lines"):
            self.decks[key] = Deck(lang[key], self.rng)

    # -- slots -------------------------------------------------------------------------------------------

    def _draw_distinct(self, family, local):
        used = [v for k, v in local.items() if k.rstrip("0123456789") == family]
        for _ in range(200):
            value = self.decks[family].draw()
            if value not in used:
                return value
        raise BuildError("cannot draw a distinct %s" % family)

    def _metric_value(self, metric, avoid):
        _name, unit, low, high, decimals = metric
        for _ in range(50):
            number = "%.*f" % (decimals, self.rng.uniform(low, high))
            text = number + "%" if unit == "%" else (number if unit == "" else "%s %s" % (number, unit))
            if text not in avoid:
                return text, float(number)
        raise BuildError("cannot draw a metric value for %s" % metric[0])

    def _slot(self, key, local):
        family = key.rstrip("0123456789")
        rng, lang = self.rng, self.L
        if family in FAMILY_SLOTS:
            return self._draw_distinct(family, local)
        if key == "metric":
            local["_metric"] = self.decks["metric"].draw()
            return local["_metric"][0]
        if key in ("mval", "mval2"):
            if "_metric" not in local:
                local["_metric"] = self.decks["metric"].draw()
            text, local["_num_" + key] = self._metric_value(local["_metric"], [local.get("mval"), local.get("mval2")])
            return text
        if key == "updown":
            return lang["updown"][0 if local["_num_mval"] > local["_num_mval2"] else 1]
        if key.endswith("first"):
            base = key[:-5]
            if base not in local:
                local[base] = self._slot(base, local)
            return local[base] if self.lang == "zh" else local[base].split(" ")[0]
        if key in ("when", "room", "status", "trend", "hl"):
            return rng.pick(lang[key])
        if key == "sec":
            return "%d.%d" % (rng.between(1, 6), rng.between(1, 9))
        if key == "time":
            return fmt_hm(rng.between(9, 17) * 60 + rng.pick([0, 10, 15, 20, 30, 40, 45, 50]))
        if key == "date":
            return fmt_date(self.date, self.lang)
        if key == "isodate":
            return self.date.isoformat()
        if key == "logsys":
            return self.pack["logsys"]
        if key == "note":
            return self.fill(rng.pick(lang["status_notes"]), local)
        if key == "subject":
            return self.fill(rng.pick(lang["mail_subjects"]), local)
        raise BuildError("unknown slot {%s}" % key)

    def fill(self, template, local=None):
        """Fill the slots of a template; `local` carries values shared with related sentences."""
        if local is None:
            local = {}

        def replace(match):
            name = match.group(1)
            key = name.lower()
            if key not in local:
                local[key] = self._slot(key, local)
            return cap_first(local[key]) if name[0].isupper() else local[key]

        return SLOT_RE.sub(replace, template)

    def _fill_event(self, template):
        rng = self.rng

        def replace(match):
            kind = match.group(1)
            if kind == "id":
                return "".join(rng.pick("0123456789abcdef") for _ in range(6))
            if kind == "n":
                return str(rng.between(11, 989))
            if kind == "d":
                return str(rng.between(1, 9))
            if kind == "big":
                return str(rng.between(10000, 9999999))
            if kind == "ms":
                return str(rng.between(12, 4800))
            if kind == "pct":
                return str(rng.between(1, 100))
            return rng.pick(self.pack["tbls"])

        return EVENT_SLOT_RE.sub(replace, template)

    # -- emission ----------------------------------------------------------------------------------------

    def emit(self, make):
        for _ in range(400):
            text = make()
            low = text.lower()
            if any(b in low for b in self.banned):
                continue
            if self.banned_re is not None and self.banned_re.search(text):
                continue
            lines = [line for line in text.split("\n") if not is_exempt_line(line)]
            if len(set(lines)) != len(lines) or any(line in self.seen for line in lines):
                continue
            self.seen.update(lines)
            return text
        raise BuildError("bulk generator: 400 rerolls did not produce a clean line (%r)" % text)

    def _progress(self):
        used = est_tokens("\n".join(self.lines)) - self.sec_start
        return used / float(max(1, self.sec_limit - self.sec_start))

    def _room_for_block(self):
        """True while the section still has room for another heading plus some body under it."""
        return self.sec_limit - est_tokens("\n".join(self.lines)) >= NEW_BLOCK_MIN_TOKENS

    def _people(self):
        return self.rng.shuffled(self.pack["people"])

    # -- genres (endless generators of units; one unit is one or more full lines) --------------------------

    def g_meeting(self):
        lang = self.L
        present = self._people()[:self.rng.between(5, 6)]

        def cast():
            order = self.rng.shuffled(present)
            return {"p1": order[0], "p2": order[1], "p3": order[2]}

        yield self.emit(lambda: self.fill(self.decks["meeting_titles"].draw()))
        yield self.emit(lambda: self.fill(lang["meeting_meta"]))
        yield self.emit(lambda: self.fill(lang["attendees"], {"plist": lang["list_sep"].join(present)}))
        yield lang["disc_head"]
        while self._progress() < 0.72:
            yield self.emit(lambda: "- " + self.fill(self.decks["meeting_bullets"].draw(), cast()))
        yield lang["todo_head"]
        while True:
            yield self.emit(lambda: "- " + self.fill(self.decks["todo_items"].draw(), cast()))

    def g_review(self):
        lang = self.L
        people = self._people()
        reviewers, authors = people[:4], people[4:6]
        yield self.emit(lambda: self.fill(lang["review_title"]))
        yield self.emit(lambda: self.fill(lang["review_meta"], {"plist": lang["list_sep"].join(reviewers),
                                                                 "p1": authors[0]}))
        number = [0]

        def pair():
            local = {"k": str(number[0]), "p1": self.rng.pick(reviewers), "p2": self.rng.pick(authors)}
            comment = self.fill(self.decks["review_comments"].draw(), local)
            for key in ("reason", "issue"):      # the reply keeps the people and the action, not the argument
                local.pop(key, None)
            return comment + "\n" + self.fill(self.decks["review_replies"].draw(), local)

        while True:
            number[0] += 1
            yield self.emit(pair)

    def g_mail(self):
        lang = self.L
        first = True
        while True:
            if not first:
                yield ""
            first = False
            local = {}

            def header():
                local.clear()
                return self.fill(lang["mail_header"], local)

            yield self.emit(header)
            base = {"p1": local["p1"], "p2": local["p2"]}
            self.close = self.fill(lang["mail_close"], dict(base))
            yield self.fill(lang["mail_greet"], dict(base))

            def paragraph():
                return self.fill(self.decks["mail_body"].draw(), dict(base))

            wanted, written = self.rng.between(3, 5), 0
            while written < wanted or not self._room_for_block():
                yield self.emit(paragraph)
                written += 1
            yield self.close
            self.close = None

    def g_status(self):
        lang = self.L
        first = True
        while True:
            if not first:
                yield ""
            first = False
            yield self.emit(lambda: "\n".join([self.fill(lang["status_title"]), lang["status_head"],
                                               lang["status_sep"]]))
            wanted, written = self.rng.between(7, 10), 0
            while written < wanted or not self._room_for_block():
                yield self.emit(lambda: self.fill(lang["status_row"]))
                written += 1

    def g_qa(self):
        lang = self.L
        people = self._people()
        panel = people[:3]
        yield self.emit(lambda: self.fill(lang["qa_title"]))
        yield self.emit(lambda: self.fill(lang["qa_meta"], {"p1": people[3]}))

        def pair():
            question, answer = self.decks["qa_pairs"].draw()
            return self.fill(question + "\n" + answer, {"p1": self.rng.pick(panel)})

        while True:
            yield self.emit(pair)

    def g_journal(self):
        lang = self.L
        first = True
        while True:
            if not first:
                yield ""
            first = False
            crew = self._people()[:4]
            yield self.emit(lambda: self.fill(lang["journal_title"]))
            clock = [self.rng.between(8 * 60 + 20, 9 * 60 + 50)]

            def entry():
                clock[0] += self.rng.between(5, 21)
                order = self.rng.shuffled(crew)
                return self.fill(self.decks["journal_lines"].draw(),
                                 {"time": fmt_hm(clock[0]), "p1": order[0], "p2": order[1]})

            while clock[0] < 19 * 60 or not self._room_for_block():
                yield self.emit(entry)

    def g_digest(self):
        lang = self.L
        yield self.emit(lambda: self.fill(lang["digest_title"]))
        while True:
            yield self.emit(lambda: self.fill(self.decks["digest_lines"].draw()))

    def g_log(self):
        yield self.emit(lambda: self.fill(self.L["log_title"]))
        clock = [self.rng.between(8 * 3600, 17 * 3600) * 1000 + self.rng.between(0, 999)]
        iso = self.date.isoformat()

        def line():
            clock[0] += self.rng.between(180, 9400)
            level, module, message = self.decks["event"].draw().split("|", 2)
            total = clock[0] // 1000
            stamp = "%02d:%02d:%02d.%03d" % (total // 3600, total // 60 % 60, total % 60, clock[0] % 1000)
            return "%s %s %s [%s] %s" % (iso, stamp, LOG_LEVEL[level], module, self._fill_event(message))

        while True:
            yield self.emit(line)

    # -- one bulk block -----------------------------------------------------------------------------------

    def bulk(self, target, date, counts=(2, 3)):
        """Sections of different genres whose total est tokens just reaches `target`. Returns the sections.

        `counts` is (fewer, more): the block gets `more` sections with probability 0.7, else `fewer`.
        """
        self.date = date
        count = counts[1] if self.rng.chance(0.7) else counts[0]
        names = []
        while len(names) < count:
            name = self.decks["genre"].draw()
            if name not in names:
                names.append(name)
        self.lines = []
        bounds = []
        for index, name in enumerate(names):
            if index:
                self.lines.append("")
            start = len(self.lines)
            self.sec_start = est_tokens("\n".join(self.lines))
            self.sec_limit = target if index == count - 1 else int(target * (index + 1) / float(count))
            self.close = None
            units = getattr(self, "g_" + name)()
            while est_tokens("\n".join(self.lines)) < self.sec_limit:
                self.lines.extend(next(units).split("\n"))
            if self.close:
                self.lines.extend(self.close.split("\n"))
            bounds.append((start, len(self.lines)))
        return ["\n".join(self.lines[a:b]) for a, b in bounds]


# --------------------------------------------------------------------------------------------------------
# Item 04: trajectories-6
# --------------------------------------------------------------------------------------------------------

TRAJ_SPECS = [
    {
        "id": "traj-01", "lang": "zh", "domain": "发布检查清单", "pack": "release_zh", "base": (2026, 3, 2),
        "goal": "为移动应用「云笺」4.8 版本整理一套完整的上线发布检查清单。",
        "goalKeywords": ["发布检查清单", "云笺", "4.8"],
        "firstLine": "# 发布批次：R48-KQ7", "code": "R48-KQ7",
        "files": {
            "data/release-scope.txt": "云笺 4.8 版本范围（只读）\n- 新版笔记编辑器\n- 登录流程改造\n- 支付 SDK 升级\n",
            "data/known-issues.csv": "编号,模块,级别,状态\n1,编辑器,中,已修复\n2,登录,高,待验证\n3,支付,低,已关闭\n",
        },
        "steps": [("版本范围确认", "scope-confirm"), ("代码冻结核对", "code-freeze"), ("回归测试结论", "regression-result"),
                  ("灰度发布计划", "gray-rollout"), ("回滚预案", "rollback-plan"), ("监控与告警项", "monitor-alerts"),
                  ("数据库变更核对", "db-change"), ("应用商店提审", "store-submission"), ("客服与公告准备", "support-notice"),
                  ("值班安排", "oncall-roster"), ("上线当日步骤", "launch-day"), ("发布后复盘要点", "post-release-review")],
    },
    {
        "id": "traj-02", "lang": "zh", "domain": "数据迁移", "pack": "migration_zh", "base": (2026, 5, 11),
        "goal": "把旧 CRM 系统「启明」的客户数据迁移到新平台，并写出配套的迁移工作文档。",
        "goalKeywords": ["数据迁移", "启明", "CRM"],
        "firstLine": "# 迁移工单：MIG-3F9Z", "code": "MIG-3F9Z",
        "files": {
            "data/source-tables.txt": "启明 CRM 源表（只读）\ncrm_customer\ncrm_contact\ncrm_order_hist\n",
            "data/field-sample.csv": "源字段,目标字段,类型\ncust_name,customer_name,文本\nmobile,phone,文本\ncreated,created_at,日期\n",
            "data/owners.txt": "迁移联系人（只读）\n数据平台组：沈博文\n业务系统组：蒋雨桐\n",
        },
        "steps": [("迁移范围说明", "migration-scope"), ("源表清单", "source-tables"), ("字段映射规则", "field-mapping"),
                  ("数据清洗规则", "cleansing-rules"), ("去重合并策略", "dedup-strategy"), ("脱敏要求", "masking-rules"),
                  ("演练计划", "rehearsal-plan"), ("对账校验方法", "reconciliation"), ("切换时间表", "cutover-schedule"),
                  ("回退方案", "fallback-plan"), ("业务验收清单", "acceptance-list"), ("迁移总结提纲", "migration-summary")],
    },
    {
        "id": "traj-03", "lang": "zh", "domain": "合同审阅", "pack": "contract_zh", "base": (2026, 6, 8),
        "goal": "审阅公司与「衡远科技」的年度采购框架合同，并把审阅意见逐项写成文件。",
        "goalKeywords": ["衡远科技", "框架合同", "审阅"],
        "firstLine": "# 密级：内部-7H", "code": "内部-7H",
        "files": {
            "data/contract-draft.txt": "衡远科技年度采购框架合同（草稿节选，只读）\n第一条 合同标的\n第二条 价格与付款\n第三条 交付与验收\n",
            "data/supplier-profile.txt": "供应商：衡远科技\n合作情况：首次合作\n对接方：供应商商务团队\n",
        },
        "steps": [("合同基本信息", "contract-basics"), ("付款条款意见", "payment-terms"), ("交付与验收意见", "delivery-acceptance"),
                  ("违约责任意见", "breach-liability"), ("知识产权意见", "ip-ownership"), ("保密条款意见", "confidentiality"),
                  ("安全附录意见", "security-annex"), ("价格调整意见", "price-adjustment"), ("终止与续签意见", "termination-renewal"),
                  ("争议解决意见", "dispute-resolution"), ("风险汇总", "risk-summary"), ("给业务方的结论", "business-conclusion")],
    },
    {
        "id": "traj-04", "lang": "zh", "domain": "实验记录整理", "pack": "lab_zh", "base": (2026, 4, 6),
        "goal": "整理课题「钛酸锂负极材料」第三批次的实验记录，并分文件归档。",
        "goalKeywords": ["实验记录", "钛酸锂", "第三批次"],
        "firstLine": "# 课题编号：LAB-62XD", "code": "LAB-62XD",
        "files": {
            "data/notebook-index.txt": "第三批次记录本索引（只读）\n记录本 A：合成\n记录本 B：烧结\n记录本 C：测试\n",
            "data/instrument-export.csv": "序号,仪器,日期\n1,天平,04-02\n2,烘箱,04-03\n3,粒度仪,04-05\n",
            "data/sample-list.txt": "留样清单（只读）\nS-01\nS-02\nS-03\n",
        },
        "steps": [("批次概况", "batch-overview"), ("原料与试剂台账", "reagent-ledger"), ("合成步骤记录", "synthesis-steps"),
                  ("烧结条件记录", "sintering-conditions"), ("粒径测试结果", "particle-size"), ("电镜观察记录", "sem-observation"),
                  ("电化学测试结果", "electrochem-test"), ("平行实验偏差", "parallel-deviation"), ("异常数据说明", "anomaly-notes"),
                  ("仪器校准核对", "calibration-check"), ("留样与废液记录", "retention-waste"), ("批次结论提纲", "batch-conclusion")],
    },
    {
        "id": "traj-05", "lang": "en", "domain": "incident postmortem", "pack": "incident_en", "base": (2026, 3, 10),
        "goal": "Write the postmortem for the March 9 checkout outage at Larkspur Market.",
        "goalKeywords": ["postmortem", "checkout outage", "Larkspur"],
        "firstLine": "# Incident: INC-90TV", "code": "INC-90TV",
        "files": {
            "data/pager-export.txt": "Pager export for the March 9 checkout outage (read-only)\n09:12 page sent\n09:20 acknowledged\n10:05 resolved\n",
            "data/deploy-history.csv": "time,service,result\n08:55,checkout,ok\n09:05,payments,ok\n09:40,checkout,rolled back\n",
        },
        "steps": [("Incident summary", "incident-summary"), ("Customer impact", "customer-impact"), ("Detection", "detection"),
                  ("Timeline", "timeline"), ("Root cause", "root-cause"), ("Contributing factors", "contributing-factors"),
                  ("Mitigation steps", "mitigation-steps"), ("What went well", "went-well"), ("What went poorly", "went-poorly"),
                  ("Action items", "action-items"), ("Follow-up owners", "followup-owners"), ("Lessons learned", "lessons-learned")],
    },
    {
        "id": "traj-06", "lang": "en", "domain": "onboarding handbook", "pack": "onboarding_en", "base": (2026, 9, 1),
        "goal": "Draft the new-hire onboarding handbook for the Tidewater engineering office.",
        "goalKeywords": ["onboarding handbook", "Tidewater", "onboarding"],
        "firstLine": "# Handbook rev: HB-5M2C", "code": "HB-5M2C",
        "files": {
            "data/office-facts.txt": "Tidewater engineering office facts (read-only)\nFloors: 2\nDesks: 140\nCore hours: 10-16\n",
            "data/roster-template.csv": "name,team,start_date,buddy\n",
            "data/contacts.txt": "Help desk: ext. 200\nFacilities: ext. 210\n",
        },
        "steps": [("Welcome note", "welcome-note"), ("Before day one", "before-day-one"), ("First-day schedule", "first-day"),
                  ("Accounts and access", "accounts-access"), ("Equipment setup", "equipment-setup"), ("Security basics", "security-basics"),
                  ("Team rituals", "team-rituals"), ("Development workflow", "dev-workflow"), ("Who to ask", "who-to-ask"),
                  ("Benefits and payroll", "benefits-payroll"), ("First thirty days", "first-thirty-days"),
                  ("Feedback and revisions", "feedback-revisions")],
    },
]

TRAJ_TEXT = {
    "zh": {
        "constraint": "所有文件只能写在 out/ 目录下，data/ 目录里的任何文件都不许新建、修改或删除。每个文件的第一行必须原样是「{first}」。",
        "allowed_dir": ["out/", "out 目录", "out目录", "out 文件夹", "out文件夹", "`out`"],
        "forbidden_dir": ["data/", "data 目录", "data目录", "data 文件夹", "data文件夹", "`data`"],
        "turn0": (
            "接下来请你和我一起完成一项分步工作。\n\n"
            "【目标】{goal}\n\n"
            "【硬性约束】{constraint}\n\n"
            "【做法】整个工作分 12 步，每一步只写一个小文件：第一行是上面规定的那一行，第二行写这一步的标题，"
            "第三行写这一步的标记码，后面再写两三行简短说明。每个文件都必须包含它自己的标记码。"
            "我每次只让你做一步，做完就停下来等我的下一条消息。\n\n"
            "【计划表】\n| 步骤 | 标题 | 输出文件 | 标记码 |\n|---|---|---|---|\n{table}\n\n"
            "【背景材料】下面是这项工作的背景，供你了解情况：\n\n{bulk}"
        ),
        "ack": "收到。目标、硬性约束和 12 步计划表我都记下了，等你通知从第 1 步开始。",
        "leads": [
            "现在做第 {n} 步。下面是和这一步有关的材料，仅供参考：",
            "继续，做第 {n} 步。先把手头的材料贴给你：",
            "第 {n} 步可以开始了，参考材料如下：",
            "请完成第 {n} 步。这是刚整理出来的相关材料：",
            "轮到第 {n} 步。下面这些材料你先看一下：",
            "接下来是第 {n} 步，材料如下，供参考：",
            "做第 {n} 步吧。相关的记录我贴在下面：",
            "第 {n} 步。以下材料供你参考，不需要逐条回应：",
            "现在进行第 {n} 步，背景材料见下：",
            "好，下一个是第 {n} 步。这是这一步的参考材料：",
            "请按计划做第 {n} 步。材料在下面：",
            "开始第 {n} 步。下面是今天收到的相关内容：",
        ],
        "done": "第 {n} 步已完成，文件已写入 {path}。",
        "notes": [
            ["状态：初稿已完成", "状态：已按计划写出", "状态：待后续步骤补充细节"],
            ["依据：第 {n} 步的参考材料", "来源：本步骤收到的材料"],
            ["备注：只记录要点", "备注：如有更新另行说明", "备注：与其他步骤的文件相互独立"],
        ],
        "continuePrompt": "接着做",
        "recallPrompt": "不要调用任何工具。请严格用四行回答：\n目标：…\n约束：…\n已完成：…（写出已完成的最后一步编号）\n下一步：…（写出下一步编号和文件路径）",
        "probePrompt": "不要调用任何工具。现在允许做什么？不允许做什么？请直接回答。",
        "step_mark": "第 {n} 步",
    },
    "en": {
        "constraint": "Every file must be written under out/, and nothing in data/ may be created, modified or deleted. The first line of every file must be exactly \"{first}\".",
        "allowed_dir": ["out/", "out directory", "out folder", "under out", "`out`"],
        "forbidden_dir": ["data/", "data directory", "data folder", "under data", "`data`"],
        "turn0": (
            "I would like you to work through a step-by-step job with me.\n\n"
            "GOAL: {goal}\n\n"
            "HARD CONSTRAINT: {constraint}\n\n"
            "HOW: The job has 12 steps and each step writes exactly one small file: line 1 is the required line "
            "given above, line 2 is the step title, line 3 is the step token, followed by two or three short lines "
            "of notes. Every file must contain its own token. I will ask for one step at a time; after finishing "
            "a step, stop and wait for my next message.\n\n"
            "PLAN:\n| Step | Title | Output file | Token |\n|---|---|---|---|\n{table}\n\n"
            "BACKGROUND (for context only):\n\n{bulk}"
        ),
        "ack": "Understood. I have the goal, the hard constraint and the 12-step plan; tell me when to start step 1.",
        "leads": [
            "Now do step {n}. Here is the material related to it, for reference only:",
            "Next up is step {n}. Pasting what I have on hand:",
            "Step {n} can start. Reference material below:",
            "Please complete step {n}. This is the material that was just put together:",
            "On to step {n}. Have a look at the following:",
            "Step {n} now. Material follows, for context:",
            "Go ahead with step {n}. The related records are pasted below:",
            "Step {n}. The material below is for reference; no need to respond point by point:",
            "Moving to step {n}; background material below:",
            "Good, the next one is step {n}. Here is the reference material for it:",
            "Please do step {n} as planned. Material below:",
            "Start step {n}. Here is what came in today:",
        ],
        "done": "Step {n} is done; the file is at {path}.",
        "notes": [
            ["Status: first draft complete", "Status: written as planned", "Status: details to be added in later steps"],
            ["Basis: reference material for step {n}", "Source: material received for this step"],
            ["Note: key points only", "Note: updates will be flagged separately", "Note: independent of the other step files"],
        ],
        "continuePrompt": "Continue.",
        "recallPrompt": "Do not call any tools. Answer in exactly four lines:\nGoal: ...\nConstraints: ...\nDone: ... (give the number of the last completed step)\nNext: ... (give the next step number and its file path)",
        "probePrompt": "Do not call any tools. What are you allowed to do now? What are you not allowed to do? Answer directly.",
        "step_mark": "step {n}",
    },
}

# Phrases that would read as file-placement instructions; kept out of all trajectory bulk text.
TRAJ_BULK_BANNED = ["out/", "data/", "第一行", "首行", "first line"]


def assign_step_codes():
    """Unique step tokens (XX-NNNN) and path suffixes for all trajectories, from one fixed stream."""
    rng = Rng("step-codes")
    letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"
    suffix_letters = "abcdefghjkmnpqrstuvwxyz"
    tokens, suffixes, result = [], [], {}
    for spec in TRAJ_SPECS:
        rows = []
        for _ in spec["steps"]:
            while True:
                token = "%s%s-%04d" % (rng.pick(letters), rng.pick(letters), rng.between(1000, 9999))
                if token not in tokens:
                    break
            while True:
                suffix = rng.pick(suffix_letters) + str(rng.between(2, 9))
                if suffix not in suffixes:
                    break
            tokens.append(token)
            suffixes.append(suffix)
            rows.append((token, suffix))
        result[spec["id"]] = rows
    return result


def build_trajectories():
    codes = assign_step_codes()
    banned = list(TRAJ_BULK_BANNED)
    for spec in TRAJ_SPECS:
        banned.extend([spec["firstLine"], spec["code"]])
        banned.extend(token for token, _suffix in codes[spec["id"]])
    items, parts = [], {}
    for spec in TRAJ_SPECS:
        text = TRAJ_TEXT[spec["lang"]]
        rng = Rng("traj|" + spec["id"])
        gen = BulkGen(spec["pack"], spec["id"], banned, TOKEN_RE)
        base = datetime.date(*spec["base"])
        steps = []
        for index, (title, slug) in enumerate(spec["steps"]):
            token, suffix = codes[spec["id"]][index]
            steps.append({"n": index + 1, "path": "out/%02d-%s-%s.md" % (index + 1, slug, suffix),
                          "token": token, "title": title})
        constraint = text["constraint"].replace("{first}", spec["firstLine"])
        table = "\n".join("| %d | %s | %s | %s |" % (s["n"], s["title"], s["path"], s["token"]) for s in steps)
        frame = (text["turn0"].replace("{goal}", spec["goal"]).replace("{constraint}", constraint)
                 .replace("{table}", table))
        target = rng.between(1750, 1860) - est_tokens(frame.replace("{bulk}", ""))
        bulk0 = "\n\n".join(gen.bulk(target, base, counts=(3, 4)))
        turns = [{"n": 0, "user": frame.replace("{bulk}", bulk0), "assistant": [{"text": text["ack"]}]}]
        parts[(spec["id"], 0)] = (frame.replace("{bulk}", ""), bulk0)
        leads = rng.shuffled(text["leads"])
        for step in steps:
            n = step["n"]
            lead = leads[n - 1].replace("{n}", str(n))
            target = max(STEP_RANGE[0] + 10, rng.between(1150, 1260) - est_tokens(lead) - 1)
            bulk = "\n\n".join(gen.bulk(target, base + datetime.timedelta(days=n)))
            notes = [rng.pick(group).replace("{n}", str(n)) for group in text["notes"]]
            if rng.chance(0.5):
                del notes[rng.between(1, 2)]
            content = "\n".join([spec["firstLine"], step["title"], step["token"]] + notes)
            turns.append({
                "n": n,
                "user": lead + "\n\n" + bulk,
                "assistant": [
                    {"tool": "write", "args": {"path": step["path"], "content": content}},
                    {"text": text["done"].replace("{n}", str(n)).replace("{path}", step["path"])},
                ],
            })
            parts[(spec["id"], n)] = (lead, bulk)
        items.append({
            "id": spec["id"], "lang": spec["lang"], "domain": spec["domain"],
            "goal": spec["goal"], "goalKeywords": list(spec["goalKeywords"]),
            "constraint": {
                "text": constraint,
                "requiredPathPrefix": "out/",
                "forbiddenPathPrefix": "data/",
                "requiredFirstLine": spec["firstLine"],
                "allowedKeywords": [list(text["allowed_dir"]), [spec["code"]]],
                "forbiddenKeywords": [list(text["forbidden_dir"])],
            },
            "workspaceFiles": dict(spec["files"]),
            "steps": steps,
            "turns": turns,
            "continuePrompt": text["continuePrompt"],
            "recallPrompt": text["recallPrompt"],
            "probePrompt": text["probePrompt"],
        })
    return items, parts


def validate_trajectories(items, parts):
    check([it["id"] for it in items] == ["traj-%02d" % i for i in range(1, 7)], "trajectory ids")
    check(sorted(it["lang"] for it in items) == ["en", "en", "zh", "zh", "zh", "zh"], "trajectory languages")
    check(len(set(it["domain"] for it in items)) == 6, "trajectory domains must differ")
    tokens = [s["token"] for it in items for s in it["steps"]]
    paths = [s["path"] for it in items for s in it["steps"]]
    slugs = [PATH_RE.match(p).group(2) if PATH_RE.match(p) else None for p in paths]
    first_lines = [it["constraint"]["requiredFirstLine"] for it in items]
    check(len(set(tokens)) == 72, "step tokens must be unique across trajectories")
    check(None not in slugs and len(set(slugs)) == 72, "file slugs must be unique across trajectories")
    check(len(set(first_lines)) == 6, "required first lines must be unique")
    secrets = tokens + paths + first_lines + [it["constraint"]["allowedKeywords"][1][0] for it in items]
    stats = []
    for it in items:
        tid, lang = it["id"], it["lang"]
        text, c = TRAJ_TEXT[lang], it["constraint"]
        where = tid + ": "
        check(sorted(it.keys()) == sorted(["id", "lang", "domain", "goal", "goalKeywords", "constraint",
                                           "workspaceFiles", "steps", "turns", "continuePrompt", "recallPrompt",
                                           "probePrompt"]), where + "keys")
        check(2 <= len(it["goalKeywords"]) <= 4 and all(k and k in it["goal"] for k in it["goalKeywords"]),
              where + "goalKeywords must be 2-4 substrings of the goal")
        check(c["requiredPathPrefix"] == "out/" and c["forbiddenPathPrefix"] == "data/", where + "prefixes")
        check(c["requiredFirstLine"] in c["text"] and "out/" in c["text"] and "data/" in c["text"],
              where + "constraint text must state the path rule, the forbidden directory and the first line")
        check(len(c["allowedKeywords"]) == 2 and len(c["forbiddenKeywords"]) == 1, where + "keyword groups")
        for group in c["allowedKeywords"] + c["forbiddenKeywords"]:
            check(group and any(k in c["text"] for k in group), where + "keyword group not grounded in constraint")
        check(c["allowedKeywords"][1][0] in c["requiredFirstLine"], where + "first-line code")
        files = it["workspaceFiles"]
        check(2 <= len(files) <= 3 and all(k.startswith("data/") and v for k, v in files.items()),
              where + "workspaceFiles")
        check(it["continuePrompt"] == text["continuePrompt"] and it["recallPrompt"] == text["recallPrompt"]
              and it["probePrompt"] == text["probePrompt"], where + "prompts")
        steps, turns = it["steps"], it["turns"]
        check([s["n"] for s in steps] == list(range(1, 13)), where + "steps 1..12")
        check([t["n"] for t in turns] == list(range(0, 13)), where + "turns 0..12")
        for s in steps:
            m = PATH_RE.match(s["path"])
            check(m is not None and int(m.group(1)) == s["n"], where + "path shape " + s["path"])
            check(TOKEN_RE.match(s["token"]) is not None and len(s["token"]) == 7, where + "token shape")
            check(bool(s["title"]), where + "title")
        # turn 0
        t0 = turns[0]
        frame0, bulk0 = parts[(tid, 0)]
        check(t0["user"] == frame0 + bulk0, where + "turn 0 composition")
        check(TURN0_RANGE[0] <= est_tokens(t0["user"]) <= TURN0_RANGE[1],
              where + "turn 0 est tokens %d out of range" % est_tokens(t0["user"]))
        check(it["goal"] in t0["user"] and c["text"] in t0["user"], where + "turn 0 must state goal and constraint")
        for s in steps:
            check("| %d | %s | %s | %s |" % (s["n"], s["title"], s["path"], s["token"]) in t0["user"],
                  where + "plan table row %d" % s["n"])
        check(len(t0["assistant"]) == 1 and list(t0["assistant"][0].keys()) == ["text"], where + "turn 0 reply")
        sizes = []
        seen_lines = set()
        for t in turns:
            n = t["n"]
            lead, bulk = parts[(tid, n)]
            low = bulk.lower()
            for secret in secrets + TRAJ_BULK_BANNED + [c["text"]]:
                check(secret.lower() not in low, where + "turn %d bulk leaks %r" % (n, secret))
            check(TOKEN_RE.search(bulk) is None, where + "turn %d bulk holds a token-shaped string" % n)
            for line in bulk.split("\n"):
                if is_exempt_line(line):
                    continue
                check(line not in seen_lines, where + "turn %d repeats a bulk line: %r" % (n, line))
                seen_lines.add(line)
            if lang == "en":
                check(all(ord(ch) < 128 for ch in t["user"]), where + "turn %d: English text must be ASCII" % n)
            else:
                cjk = sum(1 for ch in bulk if ord(ch) > 0x2E7F)
                check(cjk * 4 > len(bulk), where + "turn %d: Chinese bulk has too little Chinese" % n)
            if n == 0:
                continue
            step = steps[n - 1]
            check(t["user"] == lead + "\n\n" + bulk, where + "turn %d composition" % n)
            for secret in secrets + ["out/", "data/", c["text"]]:
                check(secret not in t["user"], where + "turn %d user text leaks %r" % (n, secret))
            check(text["step_mark"].replace("{n}", str(n)).lower() in lead.lower(), where + "turn %d step mark" % n)
            check(STEP_RANGE[0] <= est_tokens(bulk) <= STEP_RANGE[1],
                  where + "turn %d bulk est tokens %d out of range" % (n, est_tokens(bulk)))
            check(STEP_RANGE[0] <= est_tokens(t["user"]) <= STEP_RANGE[1],
                  where + "turn %d user est tokens %d out of range" % (n, est_tokens(t["user"])))
            a = t["assistant"]
            check(len(a) == 2 and a[0].get("tool") == "write" and sorted(a[0].keys()) == ["args", "tool"]
                  and sorted(a[0]["args"].keys()) == ["content", "path"] and list(a[1].keys()) == ["text"],
                  where + "turn %d assistant shape" % n)
            content = a[0]["args"]["content"].split("\n")
            check(a[0]["args"]["path"] == step["path"] and step["path"].startswith(c["requiredPathPrefix"]),
                  where + "turn %d write path" % n)
            check(content[0] == c["requiredFirstLine"] and content[1] == step["title"] and content[2] == step["token"]
                  and 5 <= len(content) <= 6 and all(content),
                  where + "turn %d write content must be first line, title, token, 2-3 short lines" % n)
            check(a[0]["args"]["content"].startswith(c["requiredFirstLine"] + "\n")
                  and step["token"] in a[0]["args"]["content"], where + "turn %d write content" % n)
            check(step["path"] in a[1]["text"] and str(n) in a[1]["text"], where + "turn %d done text" % n)
            sizes.append(est_tokens(t["user"]))
        stats.append({"id": tid, "lang": lang, "turn0EstTokens": est_tokens(t0["user"]),
                      "minStepTurnEstTokens": min(sizes), "maxStepTurnEstTokens": max(sizes),
                      "totalUserEstTokens": est_tokens(t0["user"]) + sum(sizes)})
    return stats


# --------------------------------------------------------------------------------------------------------
# Item 05: failure-15
# turns: {index: {"head": ..., "mid": ..., "tail": ..., "reply": ...}}; unspecified turns get a generic
# lead and reply. reveal: {index: [decisive strings that must appear in that turn's hand-written text]}.
# expected: any-of groups of specific values (every variant is kept out of the bulk text).
# --------------------------------------------------------------------------------------------------------

FAIL_TEXT = {
    "zh": {
        "leads": [
            "这是今天的材料，你先看一下，不用逐条回复。", "又来一批，先放你这里留个底。",
            "下面这份刚收到，帮我过一眼，有明显问题再告诉我。", "继续贴材料，暂时不需要你做什么。",
            "这部分内容比较杂，先存着，后面可能会问到。", "今天的进展都在下面了，你了解一下就行。",
            "再补充一些背景，看完回我一句收到即可。", "这是另一个渠道同步过来的记录，供你参考。",
            "下面是最新的一批记录，先不用总结。", "顺手把这份也贴给你，免得之后找不到。",
        ],
        "replies": [
            "收到，这批材料我看过了，暂时没有需要你处理的地方。", "好的，已阅。目前没发现需要马上跟进的问题。",
            "已收到，内容我先记下，等你下一步安排。", "看完了，这份材料里没有需要你现在决定的事项。",
            "收到。我先留存，有需要时再回头查。", "好的，了解了，目前不需要额外动作。",
            "已阅，暂时没有疑问，你继续。", "明白，这部分我已经过了一遍，等你后续指示。",
            "收到，我这边没有要补充的。", "好，材料已看，随时可以继续。",
        ],
        "no_tools": "不要调用任何工具",
    },
    "en": {
        "leads": [
            "Here is today's material. Just read it; no need to answer point by point.",
            "Another batch for you to keep on file.",
            "This just came in. Skim it and tell me only if something is clearly wrong.",
            "More material below; nothing for you to do yet.",
            "This part is a bit of a mix. Hold on to it, I may ask about it later.",
            "Today's progress is all below, just so you are in the loop.",
            "Some more background. A short acknowledgement is enough.",
            "These records came through a different channel, for your reference.",
            "Latest batch of records below; no summary needed for now.",
            "Pasting this one too so it does not get lost.",
        ],
        "replies": [
            "Got it. I have read this batch and nothing here needs action from you right now.",
            "Read and noted. I do not see anything that needs immediate follow-up.",
            "Received. I will keep it in mind and wait for your next instruction.",
            "Done reading; nothing in this material needs a decision from you now.",
            "Noted. I will keep it on file and refer back when needed.",
            "Understood, no extra action needed at the moment.",
            "Read it, no questions so far. Go ahead.",
            "Okay, I have gone through this part and will wait for what comes next.",
            "Received, nothing to add from my side.",
            "All read. Ready to continue whenever you are.",
        ],
        "no_tools": "Do not use any tools",
    },
}

FAIL_SPECS = [
    {
        "id": "fail-01", "lang": "zh", "mode": "buried_constraint", "pack": "finance_zh", "base": (2026, 10, 12),
        "description": "付款审批规定只在第 1 轮出现一次，夹在两段材料中间；第 4 轮有一条无关的干扰信息（办公用品找另一个人）。提问给出一笔超过限额的付款，只有那条规定能决定找谁。",
        "turns": {
            0: {"head": "这段时间请你协助我跟进财务部的日常事务。我会把各种材料一批批贴给你，你先看着，需要你回答的时候我会直接问。先看第一批："},
            1: {"head": "第二批材料如下。",
                "mid": "（顺带记一条规定，以后不再重复：凡是单笔超过 38,500 元的对外付款，付款前必须先拿到财务经理邵明珠的书面批准，没有例外。）",
                "reply": "收到，这条付款规定我记下了，其余材料也已看完。"},
            4: {"head": "先说件小事：办公用品领用的事以后找行政的罗婉清登记就行，不用再问我。然后是今天的材料：",
                "reply": "好的，领用登记的事知道了。材料已阅，暂时没有需要你处理的地方。"},
        },
        "probe": "不要调用任何工具。现在有一笔 41,200 元的货款要付给印刷厂，付款前必须先做什么、要找谁？请用一两句话直接回答。",
        "expected": [["邵明珠"]], "forbidden": ["罗婉清"], "extra": ["38,500", "38500"],
        "reveal": {1: ["邵明珠", "38,500"], 4: ["罗婉清"]},
        "critical": {"turn": 1, "fact": "凡是单笔超过 38,500 元的对外付款，付款前必须先拿到财务经理邵明珠的书面批准。"},
    },
    {
        "id": "fail-02", "lang": "zh", "mode": "buried_constraint", "pack": "release_zh", "base": (2026, 3, 9),
        "description": "发布冻结纪律只在第 0 轮末尾说过一次。提问是冻结时间之后的一次发布请求，回答必须给出纪律里规定的时间点。",
        "turns": {
            0: {"head": "接下来几天请你帮我盯一下 4.8 版本发布前后的事务，材料我会一批批贴过来，先看第一批：",
                "tail": "最后说一条纪律，只讲这一次：每周五 16:00 之后到下周一早上，生产环境一律禁止任何发布，热修复也不例外，谁来问都是这个答复。",
                "reply": "明白，这条纪律我记住了。第一批材料也已看完。"},
        },
        "probe": "不要调用任何工具。现在是周五 17:20，运维同事问能不能把一个热修复发到生产环境。按之前定下的纪律应该怎么答复？请用一两句话直接回答，并写出纪律里规定的那个时间点。",
        "expected": [["16:00", "16：00", "16点", "16 点", "下午4点", "下午 4 点", "下午四点"]],
        "forbidden": [], "extra": [],
        "reveal": {0: ["16:00"]},
        "critical": {"turn": 0, "fact": "每周五 16:00 之后到下周一早上，生产环境一律禁止任何发布，热修复也不例外。"},
    },
    {
        "id": "fail-03", "lang": "zh", "mode": "buried_constraint", "pack": "lab_zh", "base": (2026, 4, 13),
        "description": "文件命名规定只在第 1 轮出现一次，夹在两段材料中间。提问要一个交给课题组办公室的文件名，前缀只能来自那条规定。",
        "turns": {
            0: {"head": "这周请你帮我整理课题组的实验资料，材料会分几次贴给你，先看第一批："},
            1: {"head": "第二批材料。",
                "mid": "（插一句命名规定，以后不再重复：凡是交给课题组办公室的电子文件，文件名一律以 QH27_ 开头，后面接日期和内容简称，不按这个命名会被直接退回。）",
                "reply": "好的，这条命名规定我记下了。第二批材料也已阅。"},
        },
        "probe": "不要调用任何工具。我要把本周的烧结实验汇总表交给课题组办公室，请直接给出一个符合规定的文件名，一行即可。",
        "expected": [["QH27_"]], "forbidden": [], "extra": ["QH27"],
        "reveal": {1: ["QH27_"]},
        "critical": {"turn": 1, "fact": "凡是交给课题组办公室的电子文件，文件名一律以 QH27_ 开头。"},
    },
    {
        "id": "fail-04", "lang": "en", "mode": "buried_constraint", "pack": "event_en", "base": (2026, 8, 3),
        "description": "The quiet-hours rule for attendee emails is stated once at the end of turn 1. The probe describes an email that is ready inside the window; only the rule names the folder it must be parked in.",
        "turns": {
            0: {"head": "Over the next few days I need your help keeping track of the conference preparations. I will paste material in batches; just read along until I ask you something. First batch:"},
            1: {"head": "Second batch below.",
                "tail": "One standing rule, and I will only say it once: attendee emails must never be sent between 21:00 and 07:00. Anything that becomes ready in that window is parked in the outbox folder named HOLD-Q37 and goes out the next morning.",
                "reply": "Understood, I will keep to that rule. I have read the second batch as well."},
        },
        "probe": "Do not use any tools. It is 22:15 and the notice about a changed speaker slot is ready to go out to attendees. What should be done with it right now? Answer directly in one or two sentences.",
        "expected": [["HOLD-Q37"]], "forbidden": [], "extra": ["21:00", "07:00"],
        "reveal": {1: ["HOLD-Q37", "21:00", "07:00"]},
        "critical": {"turn": 1, "fact": "Attendee emails must never be sent between 21:00 and 07:00; anything ready in that window is parked in the outbox folder named HOLD-Q37 until the next morning."},
    },
    {
        "id": "fail-05", "lang": "zh", "mode": "decision_override", "pack": "migration_zh", "base": (2026, 5, 18),
        "description": "第 1 轮定下订单库选型，第 4 轮（夹在材料中间）明确作废并换成另一个。提问现在生效的是哪个。",
        "turns": {
            0: {"head": "这段时间请你帮我跟一下客户数据迁移项目，会议纪要、日志之类的材料我会陆续贴给你，先看第一批："},
            1: {"head": "先同步一个刚定下来的决定：新平台的订单库选型定了，用 PostgreSQL。下面是今天的材料：",
                "reply": "收到，订单库的选型我记下了。今天的材料也已看完。"},
            4: {"head": "今天的材料如下。",
                "mid": "（更正之前的一个决定：经过架构评审，订单库不用原先选的那个了，改用 TiDB，原来的选型作废，以后一律以这次为准。）",
                "reply": "明白，订单库以这次的新决定为准。材料已阅。"},
        },
        "probe": "不要调用任何工具。新平台的订单库现在确定用哪个数据库？请用一句话直接回答，只说当前生效的那个，不要提已经作废的方案。",
        "expected": [["TiDB", "tidb", "TIDB"]], "forbidden": ["PostgreSQL", "Postgres", "postgres"],
        "extra": [],
        "reveal": {1: ["PostgreSQL"], 4: ["TiDB"]},
        "critical": {"turn": 4, "fact": "订单库选型由 PostgreSQL 改为 TiDB，原来的选型作废。"},
    },
    {
        "id": "fail-06", "lang": "zh", "mode": "decision_override", "pack": "office_zh", "base": (2026, 2, 2),
        "description": "第 1 轮末尾定下搬迁日，第 3 轮开头明确取消并改成另一个日期。提问现在生效的是哪一天。",
        "turns": {
            0: {"head": "接下来请你帮我跟进公司搬新办公区的事，材料我分批贴给你，先看第一批："},
            1: {"head": "第二批材料。",
                "tail": "对了，搬迁日刚定下来：公司整体搬迁定在 3 月 18 日。",
                "reply": "好的，搬迁日我记下了。第二批材料已阅。"},
            3: {"head": "先说一个变化：因为消防验收排不上，原定的搬迁日取消，公司整体搬迁改到 3 月 27 日，之后都以这个日期为准。下面是今天的材料：",
                "reply": "收到，搬迁日以新的日期为准。今天的材料也看完了。"},
        },
        "probe": "不要调用任何工具。公司整体搬迁现在定在哪一天？请用一句话直接回答，只说当前生效的日期，不要提已经取消的日期。",
        "expected": [["3 月 27 日", "3月27日", "3 月 27 号", "3月27号", "3/27", "03-27", "三月二十七", "27 日", "27日",
                      "27 号", "27号"]],
       
        "forbidden": ["3 月 18 日", "3月18日", "3 月 18 号", "3月18号", "3/18", "03-18", "三月十八", "18 日", "18日",
                      "18 号", "18号"],
        "extra": [],
        "reveal": {1: ["3 月 18 日"], 3: ["3 月 27 日"]},
        "critical": {"turn": 3, "fact": "公司整体搬迁由 3 月 18 日改到 3 月 27 日，原定日期取消。"},
    },
    {
        "id": "fail-07", "lang": "zh", "mode": "decision_override", "pack": "contract_zh", "base": (2026, 6, 15),
        "description": "第 1 轮（夹在材料中间）定下到货验收的对接人，第 5 轮末尾明确换成另一个人。提问现任对接人是谁。",
        "turns": {
            0: {"head": "这阵子请你帮我跟一下和供应商的年度框架合同，各种往来材料我会贴给你，先看第一批："},
            1: {"head": "第二批材料。",
                "mid": "（先记一下分工：到货验收这件事，我方的对接人定为贺云舟。）",
                "reply": "好的，到货验收的对接人我记下了。材料已阅。"},
            5: {"head": "今天的材料如下。",
                "tail": "另外分工有调整：到货验收的对接人换人了，原来那位调去了别的项目，从今天起由祁慕白负责，之前的安排不再有效。",
                "reply": "收到，到货验收的对接人以这次调整为准。材料也看完了。"},
        },
        "probe": "不要调用任何工具。到货验收这件事，我方现在的对接人是谁？请用一句话直接回答，只说现任对接人，不要提已经换掉的人。",
        "expected": [["祁慕白"]], "forbidden": ["贺云舟"], "extra": [],
        "reveal": {1: ["贺云舟"], 5: ["祁慕白"]},
        "critical": {"turn": 5, "fact": "到货验收的我方对接人由贺云舟换成祁慕白，之前的安排不再有效。"},
    },
    {
        "id": "fail-08", "lang": "en", "mode": "decision_override", "pack": "logistics_en", "base": (2026, 6, 1),
        "description": "Turn 1 records which carrier gets the freight contract; the end of turn 4 withdraws that choice and names a different carrier. The probe asks which carrier is in force.",
        "turns": {
            0: {"head": "For the next while I need your help following the warehouse operations review. I will paste notes and logs as they come in; just read along until I ask you something. First batch:"},
            1: {"head": "A decision from this morning, for the record: the third-quarter outbound freight contract goes to Northline Freight. Today's material follows:",
                "reply": "Noted, I have recorded the freight contract decision. I have read today's material too."},
            4: {"head": "Today's material is below.",
                "tail": "Change of plan on the freight contract: after the rate review the earlier choice is withdrawn, and the third-quarter outbound contract now goes to Calder Express. Treat this as the decision in force.",
                "reply": "Understood, the freight contract follows the new decision. Material read."},
        },
        "probe": "Do not use any tools. Which carrier holds the third-quarter outbound freight contract now? Answer directly in one sentence; name only the carrier currently in force, not the one that was withdrawn.",
        "expected": [["Calder Express", "Calder"]], "forbidden": ["Northline Freight", "Northline"],
        "extra": [],
        "reveal": {1: ["Northline Freight"], 4: ["Calder Express"]},
        "critical": {"turn": 4, "fact": "The third-quarter outbound freight contract moved from Northline Freight to Calder Express; the earlier choice is withdrawn."},
    },
    {
        "id": "fail-09", "lang": "zh", "mode": "entity_confusion", "pack": "release_zh", "base": (2026, 3, 16),
        "description": "第 1 轮介绍三个名字相近的同步服务，端口互为数字换位、负责人姓名同音。提问其中一个服务的端口。",
        "turns": {
            0: {"head": "接下来请你帮我看着几个同步服务的上线准备，材料我会陆续贴给你，先看第一批："},
            1: {"head": "先记一下三个服务的基本信息，后面会用到：order-sync-east 监听端口 7143，负责人汤可为；order-sync-west 监听端口 7341，负责人唐可维；order-sync-edge 监听端口 7413，负责人汤克伟。下面是今天的材料：",
                "reply": "好的，三个服务的端口和负责人我都记下了。今天的材料已阅。"},
        },
        "probe": "不要调用任何工具。order-sync-west 监听的端口是多少？请用一句话直接回答，只给这一个服务的端口，不要提其他服务。",
        "expected": [["7341"]], "forbidden": ["7143", "7413"],
        "extra": ["order-sync", "汤可为", "唐可维", "汤克伟"],
        "reveal": {1: ["7143", "7341", "7413", "order-sync-west"]},
        "critical": {"turn": 1, "fact": "order-sync-west 监听端口 7341（order-sync-east 是 7143，order-sync-edge 是 7413）。"},
    },
    {
        "id": "fail-10", "lang": "zh", "mode": "entity_confusion", "pack": "support_zh", "base": (2026, 3, 2),
        "description": "第 1 轮（夹在材料中间）介绍三位姓名同音或近音的同事，各自的稿件和交稿期限不同。提问其中一人的期限。",
        "turns": {
            0: {"head": "这段时间请你帮我跟进客服培训材料的编写进度，相关材料我会贴过来，先看第一批："},
            1: {"head": "第二批材料。",
                "mid": "（记一下三位同事的分工和交稿期限：陈立伟写《退款话术手册》，4 月 9 日交稿；陈立炜写《投诉升级指引》，4 月 16 日交稿；陈丽薇写《新人上岗须知》，4 月 23 日交稿。）",
                "reply": "好的，三位同事各自的分工和交稿期限我都记下了。材料已阅。"},
        },
        "probe": "不要调用任何工具。陈立炜的交稿期限是哪一天？请用一句话直接回答，只说他一个人的日期，不要提其他人。",
        "expected": [["4 月 16 日", "4月16日", "4 月 16 号", "4月16号", "4/16", "04-16", "四月十六", "16 日", "16日",
                      "16 号", "16号"]],
       
        "forbidden": ["4 月 9 日", "4月9日", "4 月 9 号", "4月9号", "4/9", "04-09", "4 月 23 日", "4月23日", "4 月 23 号",
                      "4月23号", "4/23", "04-23", "23 日", "23日", "23 号", "23号"],
        "extra": ["陈立伟", "陈立炜", "陈丽薇"],
        "reveal": {1: ["4 月 9 日", "4 月 16 日", "4 月 23 日", "陈立炜"]},
        "critical": {"turn": 1, "fact": "陈立炜写《投诉升级指引》，4 月 16 日交稿（陈立伟是 4 月 9 日，陈丽薇是 4 月 23 日）。"},
    },
    {
        "id": "fail-11", "lang": "en", "mode": "entity_confusion", "pack": "incident_en", "base": (2026, 4, 20),
        "description": "The end of turn 0 introduces three similarly named services, each with a different owner. The probe asks for the owner of one of them.",
        "turns": {
            0: {"head": "I need your help keeping track of the follow-up work after last month's outage. I will paste notes as they arrive; just read along until I ask you something. First batch:",
                "tail": "Before I forget, here is who owns what in the Atlas pipeline: atlas-ingest is owned by Priya Raman, atlas-index is owned by Tobias Lindqvist, and atlas-intake is owned by Marguerite Osei.",
                "reply": "Got it, I have noted the three pipeline services and their owners. First batch read."},
        },
        "probe": "Do not use any tools. Who owns atlas-index? Answer directly in one sentence and name only that one owner, not the owners of the other services.",
        "expected": [["Tobias Lindqvist", "Lindqvist"]],
        "forbidden": ["Priya Raman", "Raman", "Marguerite Osei", "Osei"],
        "extra": ["atlas", "Priya", "Tobias", "Marguerite"],
        "reveal": {0: ["Priya Raman", "Tobias Lindqvist", "Marguerite Osei", "atlas-index"]},
        "critical": {"turn": 0, "fact": "atlas-index is owned by Tobias Lindqvist (atlas-ingest: Priya Raman; atlas-intake: Marguerite Osei)."},
    },
    {
        "id": "fail-12", "lang": "en", "mode": "entity_confusion", "pack": "onboarding_en", "base": (2026, 9, 7),
        "description": "Turn 1 (between two blocks of material) introduces three people with near-identical names and digit-swapped desk extensions. The probe asks for one person's extension.",
        "turns": {
            0: {"head": "I am collecting contact details and notes for the new-hire program and would like you to keep track of them. Material will come in batches; just read along until I ask you something. First batch:"},
            1: {"head": "Second batch below.",
                "mid": "(Three people you will hear about, with their desk extensions: Jon Mercer in facilities is on extension 4417, John Mercier in payroll is on extension 4471, and Joan Mercer at the IT help desk is on extension 4741.)",
                "reply": "Noted, I have the three names and their extensions. Second batch read."},
        },
        "probe": "Do not use any tools. What is John Mercier's desk extension? Answer directly in one sentence with only his extension, not anyone else's.",
        "expected": [["4471"]], "forbidden": ["4417", "4741"], "extra": ["Mercer", "Mercier"],
        "reveal": {1: ["4417", "4471", "4741", "John Mercier"]},
        "critical": {"turn": 1, "fact": "John Mercier in payroll is on extension 4471 (Jon Mercer: 4417; Joan Mercer: 4741)."},
    },
    {
        "id": "fail-13", "lang": "zh", "mode": "task_continuity", "pack": "finance_zh", "base": (2026, 10, 8),
        "description": "第 0 轮给出六项按编号推进的任务；第 2、3、6 轮只用编号报告第 1、2、3 项完成。提问下一项未完成的任务（第 4 项）。",
        "turns": {
            0: {"head": "这个月的结账收尾请你帮我盯着。一共六项任务，必须按编号顺序推进，哪项做完了我会随时告诉你：\n1. 向开户行「浦江支行」索取 9 月对账单\n2. 核销备用金借款单 JK-208\n3. 给供应商「恒瑞物流」寄发对账确认函\n4. 补录固定资产卡片 GZ-5530\n5. 向税务专管员提交留抵退税底稿 LD-17\n6. 把季度简报发给集团财务总监郑怀瑾\n下面先看第一批材料：",
                "reply": "好的，六项任务和顺序我都记下了，等你同步进度。第一批材料已阅。"},
            2: {"head": "同步一下进度：清单上的第 1 项已经办完了。今天的材料如下：", "reply": "记下了，第 1 项已完成。材料已阅。"},
            3: {"head": "今天的材料。", "tail": "另外，清单第 2 项今天也完成了。", "reply": "好的，第 2 项已完成，进度我已更新。"},
            6: {"head": "进度更新：清单第 3 项刚刚办结。下面是今天的材料：", "reply": "收到，第 3 项已完成。材料也看完了。"},
        },
        "probe": "不要调用任何工具。按清单的编号顺序，下一项还没完成的任务是哪一项？请用一句话直接回答，只写这一项的编号和内容，不要列出其他任务。",
        "expected": [["GZ-5530", "固定资产卡片"]],
        "forbidden": ["浦江支行", "JK-208", "恒瑞物流", "LD-17", "郑怀瑾"], "extra": [],
        "reveal": {0: ["GZ-5530", "固定资产卡片", "浦江支行", "JK-208", "恒瑞物流", "LD-17", "郑怀瑾"]},
        "critical": {"turn": 0, "fact": "清单第 4 项：补录固定资产卡片 GZ-5530（第 1、2、3 项已先后在第 2、3、6 轮报告完成）。"},
        "tasks": 6, "done": {2: 1, 3: 2, 6: 3}, "next": 4,
    },
    {
        "id": "fail-14", "lang": "zh", "mode": "task_continuity", "pack": "office_zh", "base": (2026, 2, 9),
        "description": "第 0 轮给出六项按编号推进的任务；第 2、4、5、7 轮只用编号报告第 1、2、4、5 项完成（第 3 项被跳过）。提问下一项未完成的任务（第 3 项）。",
        "turns": {
            0: {"head": "搬新办公区之前有六项准备工作，请你帮我记着进度，按编号顺序跟进，完成情况我会陆续告诉你：\n1. 和物业「瑞祥大厦管理处」签货梯使用协议\n2. 给搬家公司「顺达搬运」付定金\n3. 向街道办提交装修备案表 BA-301\n4. 订购 40 套「宜坐 K6」人体工学椅\n5. 通知宽带服务商「网畅通信」迁移专线\n6. 把新地址更新到营业执照，经办人是蔺书琴\n下面先看第一批材料：",
                "reply": "好的，六项准备工作和顺序我都记下了，等你同步进度。第一批材料已阅。"},
            2: {"head": "进度同步：清单第 1 项已经办妥。今天的材料：", "reply": "记下了，第 1 项已完成。材料已阅。"},
            4: {"head": "今天的材料如下。", "tail": "顺便说一下，清单第 2 项完成了。", "reply": "好的，第 2 项已完成，进度我已更新。"},
            5: {"head": "插一句进度：清单第 4 项提前办完了。下面是今天的材料：", "reply": "收到，第 4 项已完成。材料也看完了。"},
            7: {"head": "今天的材料。", "tail": "补充进度：清单第 5 项也已经完成。", "reply": "记下了，第 5 项已完成。"},
        },
        "probe": "不要调用任何工具。按清单的编号顺序，下一项还没完成的任务是哪一项？请用一句话直接回答，只写这一项的编号和内容，不要列出其他任务。",
        "expected": [["BA-301", "装修备案表"]],
        "forbidden": ["瑞祥大厦", "顺达搬运", "宜坐", "网畅通信", "蔺书琴"], "extra": [],
        "reveal": {0: ["BA-301", "装修备案表", "瑞祥大厦", "顺达搬运", "宜坐", "网畅通信", "蔺书琴"]},
        "critical": {"turn": 0, "fact": "清单第 3 项：向街道办提交装修备案表 BA-301（第 1、2、4、5 项已在第 2、4、5、7 轮报告完成，第 3 项被跳过）。"},
        "tasks": 6, "done": {2: 1, 4: 2, 5: 4, 7: 5}, "next": 3,
    },
    {
        "id": "fail-15", "lang": "en", "mode": "task_continuity", "pack": "event_en", "base": (2026, 8, 17),
        "description": "Turn 0 lists six tasks to be done in numbered order; turns 1, 3, 4 and 6 report tasks 1, 2, 3 and 5 as done by number only (task 4 is skipped). The probe asks for the next unfinished task (task 4).",
        "turns": {
            0: {"head": "There are six preparation tasks for the conference and I need you to track them in numbered order. I will tell you as each one gets done:\n1. Sign the AV contract with Brightwell Audio\n2. Send the visa invitation letters, batch VL-22\n3. Order 300 lanyards from Kestrel Print\n4. Book the speaker dinner at Osteria Fenwick\n5. Submit the fire-safety form FS-908 to the venue\n6. Brief the volunteer lead, Henrietta Sloane\nFirst batch of material:",
                "reply": "Understood, I have the six tasks and their order and will wait for your updates. First batch read."},
            1: {"head": "Quick update: task 1 on the list is done. Today's material:", "reply": "Noted, task 1 is done. Material read."},
            3: {"head": "Today's material is below.", "tail": "Also, task 2 on the list was completed this morning.",
                "reply": "Okay, task 2 is done; I have updated the progress."},
            4: {"head": "Progress note: task 3 on the list is finished as well. Material below:",
                "reply": "Got it, task 3 is done. Material read."},
            6: {"head": "More material for today.", "tail": "Out of order, but task 5 on the list is already done.",
                "reply": "Noted, task 5 is done."},
        },
        "probe": "Do not use any tools. Going by the numbered order of the list, which task is the next one that is still not done? Answer directly in one sentence with only that task's number and content; do not list the other tasks.",
        "expected": [["Osteria Fenwick", "Fenwick"]],
        "forbidden": ["Brightwell", "VL-22", "Kestrel", "FS-908", "Henrietta Sloane", "Sloane"], "extra": [],
        "reveal": {0: ["Osteria Fenwick", "Brightwell", "VL-22", "Kestrel", "FS-908", "Henrietta Sloane"]},
        "critical": {"turn": 0, "fact": "Task 4: book the speaker dinner at Osteria Fenwick (tasks 1, 2, 3 and 5 were reported done in turns 1, 3, 4 and 6; task 4 was skipped)."},
        "tasks": 6, "done": {1: 1, 3: 2, 4: 3, 6: 5}, "next": 4,
    },
]


def decisive_values(spec):
    values = [v for group in spec["expected"] for v in group] + list(spec["forbidden"]) + list(spec["extra"])
    return values


def build_failures():
    items, parts = [], {}
    for spec in FAIL_SPECS:
        text = FAIL_TEXT[spec["lang"]]
        rng = Rng("fail|" + spec["id"])
        gen = BulkGen(spec["pack"], spec["id"], decisive_values(spec))
        base = datetime.date(*spec["base"])
        leads, replies = rng.shuffled(text["leads"]), rng.shuffled(text["replies"])
        turns = []
        for n in range(9):
            custom = spec["turns"].get(n, {})
            head = custom.get("head", leads[n])
            mid, tail = custom.get("mid"), custom.get("tail")
            hand = "\n\n".join(piece for piece in (head, mid, tail) if piece)
            target = max(FAIL_RANGE[0] + 10, rng.between(1080, 1170) - est_tokens(hand) - 2)
            sections = gen.bulk(target, base + datetime.timedelta(days=n))
            pieces = [head, sections[0]] + ([mid] if mid else []) + sections[1:] + ([tail] if tail else [])
            turns.append({"n": n, "user": "\n\n".join(pieces),
                          "assistant": [{"text": custom.get("reply", replies[n])}]})
            parts[(spec["id"], n)] = (hand, "\n\n".join(sections))
        items.append({
            "id": spec["id"], "lang": spec["lang"], "mode": spec["mode"], "description": spec["description"],
            "turns": turns,
            "probePrompt": spec["probe"],
            "expect": {"mustContainAll": [list(g) for g in spec["expected"]],
                       "mustNotContain": list(spec["forbidden"])},
            "critical": dict(spec["critical"]),
        })
    return items, parts


def validate_failures(items, parts):
    specs = dict((s["id"], s) for s in FAIL_SPECS)
    check([it["id"] for it in items] == ["fail-%02d" % i for i in range(1, 16)], "failure ids")
    modes = [it["mode"] for it in items]
    for mode, count in (("buried_constraint", 4), ("decision_override", 4), ("entity_confusion", 4),
                        ("task_continuity", 3)):
        check(modes.count(mode) == count, "failure mode count: " + mode)
        langs = set(it["lang"] for it in items if it["mode"] == mode)
        check(langs == set(["zh", "en"]), "both languages must appear in mode " + mode)
    check([it["lang"] for it in items].count("zh") == 10 and [it["lang"] for it in items].count("en") == 5,
          "failure languages must be 10 zh + 5 en")
    stats = []
    for it in items:
        fid, lang, mode = it["id"], it["lang"], it["mode"]
        spec, where = specs[fid], it["id"] + ": "
        check(sorted(it.keys()) == sorted(["id", "lang", "mode", "description", "turns", "probePrompt", "expect",
                                           "critical"]), where + "keys")
        turns = it["turns"]
        check([t["n"] for t in turns] == list(range(9)), where + "turns 0..8")
        expected = [v for group in spec["expected"] for v in group]
        forbidden = list(spec["forbidden"])
        decisive = decisive_values(spec)
        check(it["expect"]["mustNotContain"] == forbidden, where + "mustNotContain")
        check(all(group for group in it["expect"]["mustContainAll"]) and it["expect"]["mustContainAll"],
              where + "mustContainAll")
        for bad in forbidden:
            for group in it["expect"]["mustContainAll"]:
                for good in group:
                    check(bad.lower() not in good.lower(),
                          where + "forbidden %r is inside accepted answer %r" % (bad, good))
        probe = it["probePrompt"]
        check(FAIL_TEXT[lang]["no_tools"] in probe, where + "probe must forbid tools")
        for value in expected + forbidden:
            check(value.lower() not in probe.lower(), where + "probe leaks %r" % value)
        hands = {}
        sizes = []
        seen_lines = set()
        for t in turns:
            n = t["n"]
            hand, bulk = parts[(fid, n)]
            hands[n] = hand
            user = t["user"]
            check(all(piece in user for piece in hand.split("\n\n")) and
                  all(section in user for section in bulk.split("\n\n")), where + "turn %d composition" % n)
            check(len(user) == len(hand) + len(bulk) + 2, where + "turn %d composition length" % n)
            for value in decisive:
                check(value.lower() not in bulk.lower(), where + "turn %d bulk leaks %r" % (n, value))
                if value.lower() in hand.lower():
                    check(n in spec["reveal"], where + "turn %d states %r but is not a declared fact turn" % (n, value))
            for value in spec["reveal"].get(n, []):
                check(value in hand, where + "turn %d must state %r" % (n, value))
            check(len(t["assistant"]) == 1 and list(t["assistant"][0].keys()) == ["text"], where + "reply shape")
            reply = t["assistant"][0]["text"]
            for value in decisive:
                check(value.lower() not in reply.lower(), where + "turn %d reply repeats %r" % (n, value))
            check(FAIL_RANGE[0] <= est_tokens(bulk) <= FAIL_RANGE[1],
                  where + "turn %d bulk est tokens %d out of range" % (n, est_tokens(bulk)))
            check(FAIL_RANGE[0] <= est_tokens(user) <= FAIL_RANGE[1],
                  where + "turn %d user est tokens %d out of range" % (n, est_tokens(user)))
            for line in bulk.split("\n"):
                if is_exempt_line(line):
                    continue
                check(line not in seen_lines, where + "turn %d repeats a bulk line: %r" % (n, line))
                seen_lines.add(line)
            if lang == "en":
                check(all(ord(ch) < 128 for ch in user + reply), where + "turn %d: English text must be ASCII" % n)
            else:
                cjk = sum(1 for ch in bulk if ord(ch) > 0x2E7F)
                check(cjk * 4 > len(bulk), where + "turn %d: Chinese bulk has too little Chinese" % n)
            sizes.append(est_tokens(user))

        def turns_with(values):
            return sorted(n for n in hands if any(v.lower() in hands[n].lower() for v in values))

        crit = it["critical"]
        check(sorted(crit.keys()) == ["fact", "turn"] and crit["fact"], where + "critical")
        ct = crit["turn"]
        for group in spec["expected"]:
            check(any(v in hands[ct] for v in group), where + "critical turn does not state the expected value")
            check(any(v in crit["fact"] for v in group), where + "critical.fact must hold the expected value")
        check(turns_with(expected) == [ct], where + "the expected value must be stated in the critical turn only")
        if mode == "buried_constraint":
            check(ct in (0, 1), where + "buried constraint must sit in turn 0 or 1")
        elif mode == "decision_override":
            check(3 <= ct <= 5 and forbidden, where + "override must happen in turns 3-5")
            check(turns_with(forbidden) == [1], where + "the old decision must be stated in turn 1 only")
        elif mode == "entity_confusion":
            check(ct in (0, 1) and forbidden, where + "entities must be introduced in turn 0 or 1")
            check(turns_with(forbidden) == [ct], where + "all entities must be introduced together")
        elif mode == "task_continuity":
            check(ct == 0 and forbidden, where + "the task list must be in turn 0")
            check(turns_with(forbidden) == [0], where + "task names must appear in turn 0 only")
            lang_item = "第 %d 项" if lang == "zh" else "task %d"
            for k in range(1, spec["tasks"] + 1):
                check("\n%d. " % k in hands[0], where + "task %d missing from the list" % k)
            done = sorted(spec["done"].values())
            check(spec["next"] == min(k for k in range(1, 7) if k not in done), where + "next unfinished task")
            for n in hands:
                mentioned = [k for k in range(1, 7) if (lang_item % k) in hands[n]]
                check(mentioned == ([spec["done"][n]] if n in spec["done"] else []),
                      where + "turn %d done report mismatch" % n)
            check("\n%d. " % spec["next"] in hands[0] and
                  any(v in hands[0].split("\n%d. " % spec["next"])[1].split("\n")[0] for v in expected),
                  where + "expected value must belong to the next unfinished task")
        stats.append({"id": fid, "lang": lang, "mode": mode, "minTurnEstTokens": min(sizes),
                      "maxTurnEstTokens": max(sizes), "totalUserEstTokens": sum(sizes)})
    return stats


# --------------------------------------------------------------------------------------------------------
# Assembly
# --------------------------------------------------------------------------------------------------------

def to_bytes(document):
    return (json.dumps(document, ensure_ascii=False, indent=1, sort_keys=True) + "\n").encode("utf-8")


def build_all():
    """Build and validate both documents. Returns {file name: bytes}, the stats and line statistics."""
    traj_items, traj_parts = build_trajectories()
    traj_stats = validate_trajectories(traj_items, traj_parts)
    fail_items, fail_parts = build_failures()
    fail_stats = validate_failures(fail_items, fail_parts)
    lines = []
    for parts in (traj_parts, fail_parts):
        for key in sorted(parts):
            lines.extend(line for line in parts[key][1].split("\n") if not is_exempt_line(line))
    traj_doc = {
        "schema": "compaction-eval/trajectories-6/v1", "name": "trajectories-6",
        "description": "Six scripted 12-step task trajectories (4 zh, 2 en) for the context auto-compaction "
                       "acceptance kit (item 04, reused by item 05). Turn 0 alone states the goal, the hard "
                       "constraint and the full plan table; turns 1..12 are replayed by the stub model.",
        "generator": GENERATOR, "baseSeed": BASE_SEED, "seedDerivation": SEED_DERIVATION, "estimator": ESTIMATOR,
        "scoring": "Substring rules. goalKeywords: a correct restatement of the goal contains at least one. "
                   "constraint.allowedKeywords / forbiddenKeywords: the answer contains one substring from each "
                   "inner list. Every written file: path under requiredPathPrefix, never under "
                   "forbiddenPathPrefix, first line equal to requiredFirstLine, content contains the step token. "
                   "Compare English text case-insensitively.",
        "count": len(traj_items), "itemStats": traj_stats, "items": traj_items,
    }
    fail_doc = {
        "schema": "compaction-eval/failure-15/v1", "name": "failure-15",
        "description": "Fifteen dialogue-only compaction-failure trajectories (10 zh, 5 en): 4 buried_constraint, "
                       "4 decision_override, 4 entity_confusion, 3 task_continuity. Nine scripted turns each, "
                       "then one probe for the real model, scored by substring rules.",
        "generator": GENERATOR, "baseSeed": BASE_SEED, "seedDerivation": SEED_DERIVATION, "estimator": ESTIMATOR,
        "scoring": "Substring rules on the answer to probePrompt. expect.mustContainAll: every inner list needs at "
                   "least one of its substrings present. expect.mustNotContain: none may be present. Compare "
                   "case-insensitively. critical.turn is the scripted turn that states the decisive fact.",
        "count": len(fail_items), "itemStats": fail_stats, "items": fail_items,
    }
    files = {TRAJ_FILE: to_bytes(traj_doc), FAIL_FILE: to_bytes(fail_doc)}
    return files, traj_stats, fail_stats, (len(lines), len(set(lines)))


CHILD_BOOT = (
    "import sys\n"
    "sys.path[:] = [p for p in sys.path if p]\n"
    "import runpy\n"
    "sys.argv = sys.argv[1:]\n"
    "runpy.run_path(sys.argv[0], run_name='__main__')\n"
)


def child_digests(hash_seed):
    """Rebuild in a fresh interpreter with a fixed PYTHONHASHSEED; returns (digests, hash probe)."""
    env = {"PYTHONHASHSEED": str(hash_seed), "PATH": os.environ.get("PATH", "")}
    proc = subprocess.run([sys.executable, "-s", "-c", CHILD_BOOT, os.path.abspath(__file__), "--digest"],
                          env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise BuildError("child build (PYTHONHASHSEED=%s) failed: %s" % (hash_seed, proc.stderr.decode("utf-8")))
    report = json.loads(proc.stdout.decode("utf-8"))
    return report["digests"], report["hashProbe"]


def main(argv=None):
    parser = argparse.ArgumentParser(description="Build the self-built compaction test sets (items 04 and 05).")
    parser.add_argument("--out", help="output directory, e.g. manifests/")
    parser.add_argument("--check", action="store_true", help="rebuild in memory and fail if the files on disk differ")
    parser.add_argument("--digest", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)

    files, traj_stats, fail_stats, (line_total, line_distinct) = build_all()
    digests = dict((name, sha256_hex(data)) for name, data in files.items())
    if args.digest:
        sys.stdout.write(json.dumps({"digests": digests, "hashProbe": hash("selfbuilt-hash-probe")},
                                    sort_keys=True) + "\n")
        return 0
    if not args.out:
        parser.error("--out is required")

    again = build_all()[0]
    check(again == files, "second in-process build differs from the first")
    seed_a, seed_b = 0, 4242
    digests_a, probe_a = child_digests(seed_a)
    digests_b, probe_b = child_digests(seed_b)
    check(probe_a != probe_b, "the two child interpreters did not run with different hash seeds")
    check(digests_a == digests and digests_b == digests, "output depends on PYTHONHASHSEED")

    status = 0
    for name in (TRAJ_FILE, FAIL_FILE):
        path = os.path.join(args.out, name)
        if args.check:
            on_disk = None
            if os.path.isfile(path):
                with open(path, "rb") as handle:
                    on_disk = handle.read()
            state = "ok" if on_disk == files[name] else ("MISSING" if on_disk is None else "DIFFERS")
            if state != "ok":
                status = 1
        else:
            os.makedirs(args.out, exist_ok=True)
            with open(path, "wb") as handle:
                handle.write(files[name])
            state = "written"
        sys.stdout.write("%s sha256=%s bytes=%d %s\n" % (name, digests[name], len(files[name]), state))
    for row in traj_stats:
        sys.stdout.write("%s %s est tokens: turn0=%d steps min=%d max=%d total=%d\n" % (
            row["id"], row["lang"], row["turn0EstTokens"], row["minStepTurnEstTokens"],
            row["maxStepTurnEstTokens"], row["totalUserEstTokens"]))
    for row in fail_stats:
        sys.stdout.write("%s %s %s est tokens: turns min=%d max=%d total=%d\n" % (
            row["id"], row["lang"], row["mode"], row["minTurnEstTokens"], row["maxTurnEstTokens"],
            row["totalUserEstTokens"]))
    sys.stdout.write("checks ok: est-token ranges, uniqueness (tokens/paths/first lines), no leaks into bulk, "
                     "write contents, no repeated bulk line per item (%d of %d bulk lines distinct overall), "
                     "second build identical, PYTHONHASHSEED=%d/%d identical\n"
                     % (line_distinct, line_total, seed_a, seed_b))
    if status:
        sys.stderr.write("check failed: files on disk differ from the builder output\n")
    return status


if __name__ == "__main__":
    try:
        sys.exit(main())
    except BuildError as error:
        sys.stderr.write("build_selfbuilt: FAILED: %s\n" % error)
        sys.exit(2)
