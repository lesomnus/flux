| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2949 (2949..2949) | 20.2 | 30.9 | 54.3 | 72 | 2.7 / 1.8 / 1.8 / 0.9 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 472 MiB | 44.6 KiB | 0.01 |
