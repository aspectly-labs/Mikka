# Review rules

- UI copy has no filler (see [frontend design](https://github.com/aspectly-labs/Mikka-frontend/blob/main/DESIGN.md)). Flag as blocking any new
  visible string that only explains the screen, narrates what will happen next
  or reassures in a full sentence: a sheet or dialog subtitle, small print such
  as 「…不保存，也不会给 AI 看」, a status line with a next step
  (「已登录，继续检查」). Reassurance is a mark (🔒 Secured by Mikka).
- Compare rendered UI with the approved Figma frame and the reference product.
  A separate subagent reviews each screenshot before Alex sees it. Fix or list
  remaining discrepancies. Keep paid source and proprietary assets (BoardUI Pro, affectUI, beUI Pro) out of both public repositories and their images.
- Check the [Warp Factory and Stripe contracts](https://github.com/aspectly-labs/Mikka-frontend/blob/main/docs/adr/0002-capy-figma-warp-factory-and-stripe-standards.md). Retries of one request retain its work identity.
  Show only visited stages, including for quick answers.
