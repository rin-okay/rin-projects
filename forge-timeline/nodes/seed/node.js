(window.timelineNodes ??= []).push({
  type: 'seed', title: 'Change seed', badge: 'seed', color: '#70dedc',
  field: 'Noise seed', min: -1, max: 4294967295, defaultValue: 0,
  label: value => 'Noise seed → ' + value,
  run({value, state}) {
    state.active = value
    return {reseed: value}
  }
})
