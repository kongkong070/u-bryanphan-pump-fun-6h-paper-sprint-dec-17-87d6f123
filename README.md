# Confirmed-Momentum Paper Scalper

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/kongkong070/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/kongkong070/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for the pump.fun 6-hour replay. Analysis of
the dev window showed buy-share of recent flow, curve age, and moderate (not
parabolic) momentum are the useful signals, and that returns are right-tailed:
most trades lose a little, a few run far. So the bot tiers its tickets — full
reserve-cap size on strong signals (high buy share, moderate momentum, older
curve), medium on decent signals, and tiny pacing tickets on weaker ones only
while distinct-coin count lags the guardrail pace. Exits cut losses at a stop,
but let winners run behind a wide trailing giveback. Decisions use only slot
numbers and event data, so two runs of the same replay produce identical
orders. Dev-window grade-local: +0.035 SOL over 76 coins, guardrails met.
