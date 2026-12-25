| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.1 | 7.7 | 26.0 | 76 | 1.7 / 0.1 / 2.2 / 2.0 |  |
| fanout-1000x100: deliveries | 1 | 100026 (100026..100026) | 8.4 | 14.1 | 35.1 | 128 | 1.7 / 0.1 / 2.2 / 2.0 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
