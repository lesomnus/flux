| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 4.6 | 139.5 | 413.1 | 544 | 1.6 / 0.1 / 1.8 / 3.2 |  |
| fanout-1000x100: deliveries | 1 | 99632 (99632..99632) | 10.9 | 200.3 | 497.0 | 875 | 1.6 / 0.1 / 1.8 / 3.2 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
