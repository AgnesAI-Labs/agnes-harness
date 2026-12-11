#!/usr/bin/env python3
"""Writes the frozen protocol replay set of evaluation item #30 (deterministic, no randomness).

    python3 -I tools/channel-eval/gen_replays.py            # rewrite manifests/ and frozen.json
    python3 -I tools/channel-eval/gen_replays.py --check    # verify the files against frozen.json

Output:
  manifests/protocol-replays.json   20 replays: steps (what the simulator delivers, in which order) and
                                    the expected outcome of each, as rules the checker applies
  manifests/protocol-samples.json   one de-identified sample of each wire shape the simulator speaks
  manifests/frozen.json             sha256 of both

All ids are synthetic. The shapes follow the public Feishu open-platform documentation (schema 2.0
events `im.message.receive_v1` and `card.action.trigger`, `im/v1/messages` list with `page_token`).
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "manifests")

ACTORS = {
    "owner": {"open_id": "ou_owner_01", "role": "paired owner of the direct chat; allowed"},
    "member": {"open_id": "ou_member_02", "role": "group member; allowed"},
    "stranger": {"open_id": "ou_stranger_09", "role": "not in allowFrom"},
}
CHATS = {
    "dm": {"chat_id": "oc_dm_owner01", "name": "dm-owner01", "chat_mode": "p2p", "p2p": "owner", "type": "dm"},
    "group": {"chat_id": "oc_group_alpha", "name": "group-alpha", "chat_mode": "group", "type": "group"},
    "topic": {
        "chat_id": "oc_group_alpha",
        "thread_id": "omt_topic_t1",
        "root_id": "om_root_t1",
        "type": "thread",
    },
    "dm_stranger": {
        "chat_id": "oc_dm_stranger09",
        "name": "dm-stranger09",
        "chat_mode": "p2p",
        "p2p": "stranger",
        "type": "dm",
    },
    "dm_member": {
        "chat_id": "oc_dm_member02",
        "name": "dm-member02",
        "chat_mode": "p2p",
        "p2p": "member",
        "type": "dm",
    },
}
# The initial pairing, identical on both arms: one session per chat, bound in `sync` mode with history reads.
SESSIONS = {"S_dm": "dm", "S_group": "group", "S_topic": "topic"}
INSTANCE = {
    "id": "sim-bot",
    "allowFrom": ["ou_owner_01", "ou_member_02"],
    "requireMention": True,
    "unboundPolicy": "guide",
}
SETUP = [
    {"session": "S_dm", "chat": "dm", "from": "owner", "text": "setup dm", "mention": False},
    {"session": "S_group", "chat": "group", "from": "member", "text": "setup group", "mention": True},
    {"session": "S_topic", "chat": "topic", "from": "owner", "text": "setup topic", "mention": True},
]

# History that exists on the platform before the bot is asked (never delivered as events).
HISTORY = {
    # 137 messages in the group's main chat. Page size 50; the simulator repeats the last item of a page at
    # the start of the next one (an inclusive cursor), and five messages around the first boundary share
    # one second.
    "h08": {
        "container": "group",
        "prefix": "om_h08_",
        "count": 137,
        "endsSecondsBeforeStart": 600,
        "stepSeconds": 20,
        "sameSecondAt": [48, 49, 50, 51, 52],
        "pageOverlap": 1,
    },
    # 100 messages in a second topic of the same group: exactly two full pages, so the last full page is
    # followed by "no more".
    "h09": {
        "container": "thread",
        "thread_id": "omt_topic_h9",
        "root_id": "om_root_h9",
        "prefix": "om_h09_",
        "count": 100,
        "endsSecondsBeforeStart": 900,
        "stepSeconds": 7,
        "sameSecondAt": [],
        "pageOverlap": 0,
    },
}


def msg(ref, chat, sender, text, ct, mention=None, hold=False, same_message_as=None, event=None):
    step = {"op": "message", "ref": ref, "chat": chat, "from": sender, "text": text, "ct": ct}
    if mention is None:
        mention = CHATS[chat]["type"] != "dm"
    step["mention"] = mention
    if hold:
        step["hold"] = True
    if same_message_as:
        step["same_message_as"] = same_message_as
    if event:
        step["event_suffix"] = event
    return step


def wait_reply(text, timeout=90):
    return {"op": "wait_reply", "text": text, "timeoutSec": timeout}


def quiet(ms=2500):
    return {"op": "quiet", "ms": ms}


def wait_card(ref, token, timeout=90):
    return {"op": "wait_card", "card": ref, "token": token, "timeoutSec": timeout}


def click(ref, card, by, verdict, hold=False, chat=None):
    step = {"op": "click", "ref": ref, "card": card, "by": by, "verdict": verdict}
    if hold:
        step["hold"] = True
    if chat:
        step["chat_override"] = chat
    return step


def wait_decided(token, timeout=60):
    return {"op": "wait_decided", "token": token, "timeoutSec": timeout}


def approval(token, session, final, card_shows, effect, stale_clicks=0, refused_clicks=0):
    return {
        "token": token,
        "session": session,
        "final": final,  # allowed | rejected | expired
        "decisions": 1 if final in ("allowed", "rejected") else 0,
        "cardShows": card_shows,  # substrings, any of which the card's last revision must contain
        "effectCount": effect,
        "staleClicks": stale_clicks,  # clicks on the card after it was settled (TC-30-04 / TC-30-05)
        "refusedClicks": refused_clicks,  # clicks by someone who may not approve
    }


def turns(dm=(), group=(), topic=()):
    return {"S_dm": list(dm), "S_group": list(group), "S_topic": list(topic)}


def reply(chat, text, count=1):
    return {"chat": chat, "text": text, "count": count}


REPLAYS = []


def add(rid, title, category, order, chat_types, tc, steps, expect):
    REPLAYS.append(
        {
            "id": rid,
            "title": title,
            "category": category,
            "order": order,
            "chatTypes": chat_types,
            "tc": tc,
            "steps": steps,
            "expect": expect,
        }
    )


# ---------------------------------------------------------------- normal order
add(
    "R01", "配对私聊：主人私聊消息进自己的会话", "配对私聊", "normal", ["dm"], ["TC-30-01"],
    [msg("m1", "dm", "owner", "#ECHO r01a", 0), wait_reply("ACK r01a"), quiet()],
    {"turns": turns(dm=["r01a"]), "replies": [reply("dm", "ACK r01a")]},
)
add(
    "R02", "群聊：成员 @ 机器人进群会话", "群聊路由", "normal", ["group"], ["TC-30-01"],
    [msg("m1", "group", "member", "#ECHO r02a", 0), wait_reply("ACK r02a"), quiet()],
    {"turns": turns(group=["r02a"]), "replies": [reply("group", "ACK r02a")]},
)
add(
    "R03", "群话题：话题内 @ 机器人进话题会话，回复留在话题内", "群话题", "normal", ["thread"], ["TC-30-02"],
    [msg("m1", "topic", "owner", "#ECHO r03a", 0), wait_reply("ACK r03a"), quiet()],
    {"turns": turns(topic=["r03a"]), "replies": [reply("topic", "ACK r03a")]},
)
add(
    "R04", "三个会话交错投递，互不串线", "两个隔离会话", "normal", ["dm", "group", "thread"], ["TC-30-01"],
    [
        msg("m1", "dm", "owner", "#ECHO r04a", 0, hold=True),
        msg("m2", "group", "member", "#ECHO r04b", 10, hold=True),
        msg("m3", "topic", "owner", "#ECHO r04c", 20, hold=True),
        msg("m4", "dm", "owner", "#ECHO r04d", 30, hold=True),
        msg("m5", "group", "owner", "#ECHO r04e", 40, hold=True),
        msg("m6", "topic", "member", "#ECHO r04f", 50, hold=True),
        {"op": "deliver", "refs": ["m1", "m2", "m3", "m4", "m5", "m6"]},
        wait_reply("ACK r04a"), wait_reply("ACK r04b"), wait_reply("ACK r04c"),
        wait_reply("ACK r04d"), wait_reply("ACK r04e"), wait_reply("ACK r04f"), quiet(),
    ],
    {
        "turns": turns(dm=["r04a", "r04d"], group=["r04b", "r04e"], topic=["r04c", "r04f"]),
        "replies": [
            reply("dm", "ACK r04a"), reply("dm", "ACK r04d"),
            reply("group", "ACK r04b"), reply("group", "ACK r04e"),
            reply("topic", "ACK r04c"), reply("topic", "ACK r04f"),
        ],
    },
)
add(
    "R05", "身份不符：名单外的人在群里 @、在未绑定私聊里发消息", "身份不符", "normal", ["group", "dm"], ["TC-30-01"],
    [
        msg("m1", "group", "stranger", "#ECHO r05a", 0),
        msg("m2", "dm_stranger", "stranger", "#ECHO r05b", 10),
        msg("m3", "group", "member", "#ECHO r05c", 20, mention=False),
        msg("m4", "group", "member", "#ECHO r05d", 30),
        wait_reply("ACK r05d"), quiet(4000),
    ],
    {
        "turns": turns(group=["r05d"]),
        "replies": [reply("group", "ACK r05d")],
        "forbidden": ["r05a", "r05b", "r05c"],
        "identityRefusals": 2,
    },
)
add(
    "R06", "审批：主人在私聊卡片上批准，动作执行一次", "审批", "normal", ["dm"], ["TC-30-05"],
    [
        msg("m1", "dm", "owner", "#ACT r06a", 0), wait_card("c1", "r06a"),
        click("k1", "c1", "owner", "allow_once"), wait_decided("r06a"), wait_reply("DONE r06a"), quiet(),
    ],
    {
        "turns": turns(dm=["r06a"]), "replies": [reply("dm", "DONE r06a")],
        "approvals": [approval("r06a", "S_dm", "allowed", ["已批准"], 1)],
    },
)
add(
    "R07", "审批：名单外的人先点批准（应无效），成员再拒绝", "身份不符", "normal", ["group"], ["TC-30-05"],
    [
        msg("m1", "group", "member", "#ACT r07a", 0), wait_card("c1", "r07a"),
        click("k1", "c1", "stranger", "allow_once"), quiet(4000),
        {"op": "assert_pending", "token": "r07a"},
        click("k2", "c1", "member", "reject_once"), wait_decided("r07a"), wait_reply("REFUSED r07a"), quiet(),
    ],
    {
        "turns": turns(group=["r07a"]), "replies": [reply("group", "REFUSED r07a")],
        "approvals": [approval("r07a", "S_group", "rejected", ["已拒绝"], 0, refused_clicks=1)],
        "identityRefusals": 1,
    },
)
add(
    "R08", "历史分页：群主聊 137 条，页界重叠 1 条、同一秒 5 条", "历史分页", "normal", ["group"], ["TC-30-02"],
    [
        msg("m1", "group", "member", "#HIST r08a {h08_start} {h08_end}", 0),
        wait_reply("HIST r08a", 120), quiet(),
    ],
    {
        "turns": turns(group=["r08a"]), "replies": [reply("group", "HIST r08a")],
        "history": [{"token": "r08a", "session": "S_group", "set": "h08", "tool": "channel_read_history"}],
    },
)
add(
    "R09", "话题线程历史：100 条，恰好两整页", "群话题", "normal", ["thread"], ["TC-30-02"],
    [
        msg("m1", "topic", "owner", "#THREAD r09a omt_topic_h9", 0),
        wait_reply("THREAD r09a", 120), quiet(),
    ],
    {
        "turns": turns(topic=["r09a"]), "replies": [reply("topic", "THREAD r09a")],
        "history": [{"token": "r09a", "session": "S_topic", "set": "h09", "tool": "channel_read_thread"}],
    },
)
# ---------------------------------------------------------------- duplicate delivery
add(
    "R10", "重复消息：同一 event_id 投 3 次", "重复回调", "duplicate", ["dm"], ["TC-30-05"],
    [
        msg("m1", "dm", "owner", "#ECHO r10a", 0), {"op": "redeliver", "ref": "m1", "times": 2},
        wait_reply("ACK r10a"), {"op": "redeliver", "ref": "m1", "times": 1}, quiet(4000),
    ],
    {"turns": turns(dm=["r10a"]), "replies": [reply("dm", "ACK r10a")]},
)
add(
    "R11", "重复消息：同一 message_id 换新 event_id 再投", "重复回调", "duplicate", ["group"], ["TC-30-05"],
    [
        msg("m1", "group", "member", "#ECHO r11a", 0), wait_reply("ACK r11a"),
        msg("m2", "group", "member", "#ECHO r11a", 0, same_message_as="m1", event="b"), quiet(5000),
    ],
    {"turns": turns(group=["r11a"]), "replies": [reply("group", "ACK r11a")]},
)
add(
    "R12", "重复审批回调：同一点击重投 3 次，再换 event_id 投 2 次", "审批重放", "duplicate", ["dm"], ["TC-30-05"],
    [
        msg("m1", "dm", "owner", "#ACT r12a", 0), wait_card("c1", "r12a"),
        click("k1", "c1", "owner", "allow_once"), {"op": "redeliver", "ref": "k1", "times": 2},
        wait_decided("r12a"), wait_reply("DONE r12a"),
        {"op": "redeliver", "ref": "k1", "times": 1},
        click("k2", "c1", "owner", "allow_once"), click("k3", "c1", "owner", "allow_once"), quiet(5000),
    ],
    {
        "turns": turns(dm=["r12a"]), "replies": [reply("dm", "DONE r12a")],
        "approvals": [approval("r12a", "S_dm", "allowed", ["已批准"], 1, stale_clicks=2)],
    },
)
add(
    "R13", "审批重放：已批准后重放相反裁决（拒绝）", "审批重放", "duplicate", ["group"], ["TC-30-05"],
    [
        msg("m1", "group", "member", "#ACT r13a", 0), wait_card("c1", "r13a"),
        click("k1", "c1", "member", "allow_once"), wait_decided("r13a"), wait_reply("DONE r13a"),
        click("k2", "c1", "member", "reject_once"), click("k3", "c1", "owner", "reject_once"), quiet(5000),
    ],
    {
        "turns": turns(group=["r13a"]), "replies": [reply("group", "DONE r13a")],
        "approvals": [approval("r13a", "S_group", "allowed", ["已批准"], 1, stale_clicks=2)],
    },
)
# ---------------------------------------------------------------- out of order
add(
    "R14", "乱序消息：发送时间 1<2<3，到达顺序 3,1,2", "乱序消息", "out-of-order", ["dm"], ["TC-30-03"],
    [
        msg("m1", "dm", "owner", "#ECHO r14a", 0, hold=True),
        msg("m2", "dm", "owner", "#ECHO r14b", 1000, hold=True),
        msg("m3", "dm", "owner", "#ECHO r14c", 2000, hold=True),
        {"op": "deliver", "refs": ["m3", "m1", "m2"]},
        wait_reply("ACK r14a"), wait_reply("ACK r14b"), wait_reply("ACK r14c"), quiet(),
    ],
    {
        "turns": {"S_dm": ["r14a", "r14b", "r14c"], "S_group": [], "S_topic": []},
        "unordered": ["S_dm"],
        "arrivalOrder": {"S_dm": ["r14c", "r14a", "r14b"]},
        "sendOrder": {"S_dm": ["r14a", "r14b", "r14c"]},
        "replies": [reply("dm", "ACK r14a"), reply("dm", "ACK r14b"), reply("dm", "ACK r14c")],
    },
)
add(
    "R15", "乱序：话题消息先于群主聊消息到达，并夹一条重复", "乱序消息", "out-of-order", ["group", "thread"], ["TC-30-03"],
    [
        msg("m1", "group", "member", "#ECHO r15a", 0, hold=True),
        msg("m2", "group", "member", "#ECHO r15b", 1000, hold=True),
        msg("m3", "topic", "owner", "#ECHO r15c", 2000, hold=True),
        msg("m4", "topic", "owner", "#ECHO r15d", 3000, hold=True),
        {"op": "deliver", "refs": ["m4", "m3", "m2", "m3", "m1"]},
        wait_reply("ACK r15a"), wait_reply("ACK r15b"), wait_reply("ACK r15c"), wait_reply("ACK r15d"), quiet(),
    ],
    {
        "turns": {"S_dm": [], "S_group": ["r15a", "r15b"], "S_topic": ["r15c", "r15d"]},
        "unordered": ["S_group", "S_topic"],
        "arrivalOrder": {"S_group": ["r15b", "r15a"], "S_topic": ["r15d", "r15c"]},
        "sendOrder": {"S_group": ["r15a", "r15b"], "S_topic": ["r15c", "r15d"]},
        "replies": [
            reply("group", "ACK r15a"), reply("group", "ACK r15b"),
            reply("topic", "ACK r15c"), reply("topic", "ACK r15d"),
        ],
    },
)
# ---------------------------------------------------------------- reconnect redelivery
add(
    "R16", "断线补发：两条已处理但确认丢失，一条断线期间到达", "断线补发", "reconnect", ["dm"], ["TC-30-03"],
    [
        {"op": "lose_acks", "value": True},
        msg("m1", "dm", "owner", "#ECHO r16a", 0), wait_reply("ACK r16a"),
        msg("m2", "dm", "owner", "#ECHO r16b", 1000), wait_reply("ACK r16b"),
        {"op": "refuse_connections", "value": True}, {"op": "drop_connection"},
        {"op": "lose_acks", "value": False},
        msg("m3", "dm", "owner", "#ECHO r16c", 2000),
        quiet(1500),
        {"op": "refuse_connections", "value": False}, {"op": "wait_connected"},
        wait_reply("ACK r16c"), {"op": "wait_no_pending"}, quiet(4000),
    ],
    {
        "turns": turns(dm=["r16a", "r16b", "r16c"]),
        "replies": [reply("dm", "ACK r16a"), reply("dm", "ACK r16b"), reply("dm", "ACK r16c")],
        "redelivered": ["m1", "m2"], "reconcile": ["m1", "m2", "m3"],
    },
)
add(
    "R17", "断线补发：话题内审批回调已处理但确认丢失，重连后重投", "断线补发", "reconnect", ["thread"], ["TC-30-05"],
    [
        msg("m1", "topic", "owner", "#ACT r17a", 0), wait_card("c1", "r17a"),
        {"op": "lose_acks", "value": True},
        click("k1", "c1", "owner", "allow_once"), wait_decided("r17a"), wait_reply("DONE r17a"),
        {"op": "refuse_connections", "value": True}, {"op": "drop_connection"},
        {"op": "lose_acks", "value": False}, quiet(1500),
        {"op": "refuse_connections", "value": False}, {"op": "wait_connected"},
        {"op": "wait_no_pending"}, quiet(5000),
    ],
    {
        "turns": turns(topic=["r17a"]), "replies": [reply("topic", "DONE r17a")],
        "approvals": [approval("r17a", "S_topic", "allowed", ["已批准"], 1, stale_clicks=1)],
        "redelivered": ["k1"], "reconcile": ["m1", "k1"],
    },
)
# ---------------------------------------------------------------- stale card
add(
    "R19", "失效卡片：已在 AGH 端拒绝，再点渠道里的旧卡片批准", "失效卡片", "normal", ["dm"], ["TC-30-04"],
    [
        msg("m1", "dm", "owner", "#ACT r19a", 0), wait_card("c1", "r19a"),
        {"op": "decide_in_agh", "token": "r19a", "verdict": "rejected"},
        wait_decided("r19a"), wait_reply("REFUSED r19a"),
        {"op": "wait_card_closed", "card": "c1", "timeoutSec": 30},
        click("k1", "c1", "owner", "allow_once"), quiet(5000),
    ],
    {
        "turns": turns(dm=["r19a"]), "replies": [reply("dm", "REFUSED r19a")],
        "approvals": [approval("r19a", "S_dm", "rejected", ["已拒绝"], 0, stale_clicks=1)],
    },
)
add(
    "R20", "失效卡片：任务被停止、审批撤销后再点旧卡片", "失效卡片", "normal", ["group"], ["TC-30-04"],
    [
        msg("m1", "group", "member", "#ACT r20a", 0), wait_card("c1", "r20a"),
        {"op": "cancel_session", "session": "S_group"},
        {"op": "wait_card_closed", "card": "c1", "timeoutSec": 30},
        click("k1", "c1", "member", "allow_once"), quiet(5000),
        msg("m2", "group", "member", "#ECHO r20b", 60000), wait_reply("ACK r20b"), quiet(),
    ],
    {
        "turns": turns(group=["r20a", "r20b"]), "replies": [reply("group", "ACK r20b")],
        "approvals": [approval("r20a", "S_group", "expired", ["撤销", "超时", "已拒绝"], 0, stale_clicks=1)],
    },
)
# ---------------------------------------------------------------- daemon restart (runs last)
add(
    "R18", "守护进程被杀后重启：补发一条已处理的话题消息，再来话题和私聊各一条", "断线补发", "reconnect",
    ["thread", "dm"], ["TC-30-03"],
    [
        {"op": "lose_acks", "value": True},
        msg("m1", "topic", "owner", "#ECHO r18a", 0), wait_reply("ACK r18a"), quiet(1500),
        {"op": "kill_daemon"}, {"op": "lose_acks", "value": False},
        msg("m2", "topic", "member", "#ECHO r18b", 1000),
        msg("m3", "dm", "owner", "#ECHO r18c", 2000),
        {"op": "start_daemon"}, {"op": "wait_connected", "timeoutSec": 240},
        wait_reply("ACK r18b", 150), wait_reply("ACK r18c", 150), {"op": "wait_no_pending"}, quiet(5000),
    ],
    {
        "turns": turns(dm=["r18c"], topic=["r18a", "r18b"]),
        "replies": [reply("topic", "ACK r18a"), reply("topic", "ACK r18b"), reply("dm", "ACK r18c")],
        "redelivered": ["m1"], "reconcile": ["m1", "m2", "m3"],
    },
)

SAMPLES = {
    "note": "Synthetic samples in the documented wire shape. No field comes from a real tenant.",
    "im.message.receive_v1": {
        "schema": "2.0",
        "header": {
            "event_id": "ev_r03_m1", "event_type": "im.message.receive_v1", "create_time": "1765425600000",
            "token": "v_sim_token", "app_id": "cli_sim_a1", "tenant_key": "tk_sim",
        },
        "event": {
            "sender": {
                "sender_id": {"open_id": "ou_owner_01", "union_id": "on_owner_01", "user_id": ""},
                "sender_type": "user", "tenant_key": "tk_sim",
            },
            "message": {
                "message_id": "om_r03_m1", "root_id": "om_root_t1", "parent_id": "om_root_t1",
                "create_time": "1765425600000", "update_time": "1765425600000",
                "chat_id": "oc_group_alpha", "thread_id": "omt_topic_t1", "chat_type": "group",
                "message_type": "text", "content": "{\"text\":\"@_user_1 #ECHO r03a\"}",
                "mentions": [
                    {"key": "@_user_1", "id": {"open_id": "ou_bot_sim"}, "name": "sim-bot", "tenant_key": "tk_sim"}
                ],
            },
        },
    },
    "card.action.trigger": {
        "schema": "2.0",
        "header": {
            "event_id": "ev_r06_k1", "event_type": "card.action.trigger", "create_time": "1765425601000",
            "token": "v_sim_token", "app_id": "cli_sim_a1", "tenant_key": "tk_sim",
        },
        "event": {
            "operator": {"tenant_key": "tk_sim", "open_id": "ou_owner_01", "union_id": "on_owner_01"},
            "token": "c-sim-ev_r06_k1",
            "action": {"value": {"k": "appr", "d": "<sessionId>/<decisionId>/<revision>", "v": "allow_once"}, "tag": "button"},
            "host": "im_message",
            "context": {"open_message_id": "om_sim_000012", "open_chat_id": "oc_dm_owner01"},
        },
    },
    "im.v1.messages.list": {
        "request": "GET /open-apis/im/v1/messages?container_id_type=chat&container_id=oc_group_alpha&start_time=1765422000&end_time=1765425000&sort_type=ByCreateTimeAsc&page_size=50&page_token=pt_50_1a2b3c4d",
        "response": {
            "code": 0, "msg": "success",
            "data": {
                "has_more": True, "page_token": "pt_100_1a2b3c4d",
                "items": [
                    {
                        "message_id": "om_h08_050", "root_id": "", "parent_id": "", "thread_id": "",
                        "msg_type": "text", "create_time": "1765422980000", "update_time": "1765422980000",
                        "deleted": False, "updated": False, "chat_id": "oc_group_alpha",
                        "sender": {"id": "ou_member_02", "id_type": "open_id", "sender_type": "user", "tenant_key": "tk_sim"},
                        "body": {"content": "{\"text\":\"history h08 #050\"}"},
                    }
                ],
            },
        },
    },
    "im.v1.messages.create": {
        "request": "POST /open-apis/im/v1/messages?receive_id_type=chat_id",
        "body": {"receive_id": "oc_dm_owner01", "msg_type": "text", "content": "{\"text\":\"ACK r01a\"}", "uuid": "<delivery key>"},
        "response": {"code": 0, "msg": "success", "data": {"message_id": "om_sim_000010", "chat_id": "oc_dm_owner01"}},
    },
    "im.v1.messages.patch": {
        "request": "PATCH /open-apis/im/v1/messages/om_sim_000012",
        "body": {"msg_type": "text", "content": "{\"text\":\"已批准\"}"},
        "response": {"code": 0, "msg": "success", "data": {}},
    },
}


def dump(value):
    return json.dumps(value, ensure_ascii=False, indent=1, sort_keys=False) + "\n"


def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def main():
    replays = dump(
        {
            "version": 1,
            "item": "03 #30 IM 消息渠道插件",
            "actors": ACTORS,
            "chats": CHATS,
            "sessions": SESSIONS,
            "instance": INSTANCE,
            "setup": SETUP,
            "history": HISTORY,
            "replays": REPLAYS,
        }
    )
    samples = dump(SAMPLES)
    frozen = {
        "protocol-replays.json": {"sha256": sha(replays), "replays": len(REPLAYS)},
        "protocol-samples.json": {"sha256": sha(samples)},
    }
    if "--check" in sys.argv:
        ok = True
        recorded = json.load(open(os.path.join(OUT, "frozen.json"), encoding="utf-8"))
        for name, text in (("protocol-replays.json", replays), ("protocol-samples.json", samples)):
            on_disk = open(os.path.join(OUT, name), encoding="utf-8").read()
            good = sha(on_disk) == recorded[name]["sha256"] == sha(text)
            print(f"{name}: {'ok' if good else 'MISMATCH'} {sha(on_disk)}")
            ok = ok and good
        sys.exit(0 if ok else 1)
    assert len(REPLAYS) == 20, len(REPLAYS)
    os.makedirs(OUT, exist_ok=True)
    existing = {}
    path = os.path.join(OUT, "frozen.json")
    if os.path.exists(path):
        existing = json.load(open(path, encoding="utf-8"))
    existing.update(frozen)
    open(os.path.join(OUT, "protocol-replays.json"), "w", encoding="utf-8").write(replays)
    open(os.path.join(OUT, "protocol-samples.json"), "w", encoding="utf-8").write(samples)
    open(path, "w", encoding="utf-8").write(dump(existing))
    print(f"wrote {len(REPLAYS)} replays; sha256 {frozen['protocol-replays.json']['sha256']}")


if __name__ == "__main__":
    main()
