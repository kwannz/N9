---- MODULE MCAuthBoundary ----
EXTENDS AuthBoundary
\* 有界常量：Ceiling=1 表示 auto-accept-edits，Missing 与 full-access 均应被拒；撤销最多 2 次以覆盖递增竞态。
CeilingVal == 1
MaxRevokesVal == 2
UrlValuesVal == {"https://a.example", "https://b.example"}
====
