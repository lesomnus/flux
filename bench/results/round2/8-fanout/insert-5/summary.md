| run | n | ops/s (min..max) | p50 ms | p90 | p99 | max | CPU server / PG / bench / other | errors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| fanout-1000x100 | 1 | 100 (100..100) | 2.9 | 4.3 | 14.2 | 38 | 1.6 / 0.1 / 2.1 / 1.6 |  |
| fanout-1000x100: deliveries | 1 | 100016 (100016..100016) | 7.4 | 10.4 | 22.5 | 59 | 1.6 / 0.1 / 2.1 / 1.6 |  |

| run | expected | undelivered | out of order | gaps seen | fills | filled | bye: slow | dropped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| fanout-1000x100 | 1200000 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
