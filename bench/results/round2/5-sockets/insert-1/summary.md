| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| connect-10000 | 1 | 2931 (2931..2931) | 20.3 | 30.9 | 52.4 | 80 | 2.6 / 1.8 / 1.8 / 0.9 |  |

| run | opened | held | server RSS after | per socket | server CPU while held |
| --- | ---: | ---: | ---: | ---: | ---: |
| connect-10000 | 10000 | 10000 | 474 MiB | 44.8 KiB | 0.01 |
