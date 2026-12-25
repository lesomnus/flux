| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.2 | 6.8 | 20.2 | 45 | 1.7 / 0.1 / 2.2 / 2.4 |  |
| fanout-1000x100: deliveries | 1 | 99931 (99931..99931) | 8.8 | 13.4 | 27.5 | 69 | 1.7 / 0.1 / 2.2 / 2.4 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
