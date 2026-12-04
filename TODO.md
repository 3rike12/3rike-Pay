# TODO

Things we decided to do later, not now.

## Stocks

- [ ] **Lower the minimum order.** It is about $5 (`STOCKS_MIN_ORDER_USD=5`, roughly ₦7,500). Luno starts at ₦100. Try $1 (about ₦1,500), then check that the venue and the price impact still allow an order that small. Say "from ₦1,500" in the bot and on the landing page.
- [ ] **One naira "add money" journey into stocks.** Today `/topup` and stocks are separate. Pick the money-in route (naira bank transfer through Paycrest, or crypto), then make a short balance in the buy flow lead straight into it and back to the same buy.
