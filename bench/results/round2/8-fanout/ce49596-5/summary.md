| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 3.3 | 11.3 | 40.1 | 66 | 1.7 / 0.1 / 2.1 / 2.2 |  |
| fanout-1000x100: deliveries | 1 | 100030 (100030..100030) | 8.9 | 18.2 | 51.9 | 99 | 1.7 / 0.1 / 2.1 / 2.2 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
