| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2934 (2934..2934) | 20.3 | 30.8 | 54.0 | 74 | 2.7 / 1.8 / 1.9 / 1.0 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 468 MiB | 44.2 KiB | 0.01 |
