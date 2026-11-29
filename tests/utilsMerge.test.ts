import Utils from '../src/utils/Utils'

test('Testing merge objects', () => {
    expect(Utils.mergeObjects({ k1: 'v1' }, {})) //
        .toStrictEqual({ k1: 'v1' })

    expect(Utils.mergeObjects({ k1: 'v1' }, { k2: 'v2' })) //
        .toStrictEqual({ k1: 'v1', k2: 'v2' })

    expect(Utils.mergeObjects({ k1: 'v1', k2: 'v1' }, { k2: 'v2' })) //
        .toStrictEqual({ k1: 'v1', k2: 'v2' })

    expect(
        Utils.mergeObjects(
            {
                k1: 'v1',
                k2: {
                    k21: 'v21',
                    k22: 'v22',
                    k23: ['v23a', 'v23b'],
                    k24: ['v24a', 'v24b'],
                },
            },
            { k2: { k22: 'v22New', k23: ['v23c'] } }
        )
    ) //
        .toStrictEqual({
            k1: 'v1',
            k2: {
                k21: 'v21',
                k22: 'v22New',
                k23: ['v23c'],
                k24: ['v24a', 'v24b'],
            },
        })

    expect(
        Utils.mergeObjects({ k1: 'v1', k2: ['t1', 't2'] }, { k2: ['t3', 't4'] })
    ) //
        .toStrictEqual({ k1: 'v1', k2: ['t3', 't4'] })
})

test('Deleting keys with explicit null in mergeObjects', () => {
    expect(
        Utils.mergeObjects(
            { Mode: { Replicated: { Replicas: 1 } } },
            { Mode: { Replicated: null, Global: {} } }
        )
    ) //
        .toStrictEqual({ Mode: { Global: {} } })

    expect(Utils.mergeObjects({ k1: 'v1', k2: 'v2' }, { k1: null })) //
        .toStrictEqual({ k2: 'v2' })

    expect(Utils.mergeObjects({ k1: 'v1' }, { k2: null })) //
        .toStrictEqual({ k1: 'v1' })

    const override = { Mode: { Replicated: null, Global: {} } }
    expect(Utils.mergeObjects({}, override)) //
        .toStrictEqual({ Mode: { Global: {} } })
    expect(override).toStrictEqual({
        Mode: { Replicated: null, Global: {} },
    })

    expect(Utils.mergeObjects({ k1: 'v1' }, { k1: undefined })) //
        .toStrictEqual({ k1: 'v1' })

    expect(
        Utils.mergeObjects(
            { count: 1, enabled: true, name: 'app' },
            { count: 0, enabled: false, name: '' }
        )
    ) //
        .toStrictEqual({ count: 0, enabled: false, name: '' })

    const malicious = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":"ok"}'
    )
    const merged = Utils.mergeObjects({}, malicious)
    expect(merged).toStrictEqual({ safe: 'ok' })
    expect(({} as any).polluted).toBeUndefined()
})
