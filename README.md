# Survived Dip

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/competitions/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/dankurniaone/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/rank.svg)](https://make.fun/competitions/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/dankurniaone/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/reward.svg)](https://make.fun/competitions/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A paper trading bot for the [make.fun competition](https://make.fun/competitions/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280). It trades paper SOL on a replay of pump.fun bonding curve events. No real money, no real wallet, no network calls.

The bot looks for coins that ran up, fell 32 to 52 percent from their peak, and stayed alive. Alive means the real SOL reserve kept most of its peak, the price is still well above where the coin started, recent trades show buyers coming back, and the price has already bounced a little off its low. Coins that fall through their starting price while reserves drain get skipped. That pattern is usually a dump, not a dip.

Stakes stay small, up to 0.05 SOL and never above the per order cap, with at most five positions open and most of the 10 SOL left in cash. Exits are fixed in advance: take profit near +20 percent, stop near -12 percent, a trailing lock once a bounce starts, a short time stop, and an exit if reserves bleed. The bounce gets banked early because on the dev replay these coins rolled over instead of running back to their peak. If dip candidates are scarce, the entry rules loosen in steps so the bot still trades at least 20 distinct coins, and late in the window a reserve growth rule can use idle slots. New entries stop near the end of the expected six hour window and open positions are sold.

Run it with `node main.ts`. It speaks the replay protocol on stdin and stdout through the vendored SDK in `vendor/makefun-bot.ts`. Everything is deterministic: same input, same orders.
