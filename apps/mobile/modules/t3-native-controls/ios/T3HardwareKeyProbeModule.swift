import ExpoModulesCore
import UIKit

public final class T3HardwareKeyProbeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3HardwareKeyProbe")

    View(T3HardwareKeyProbeView.self) {
      Events("onPress")
    }
  }
}

/// Holds first responder while mounted and reports every hardware press, including keys that no
/// `UIKeyCommand` claims, so a remote or keyboard can be checked for what it actually sends.
public final class T3HardwareKeyProbeView: ExpoView {
  let onPress = EventDispatcher()
  private let emptyInputView = UIView(frame: .zero)

  public override var canBecomeFirstResponder: Bool { true }

  // Taking first responder here must not show a software keyboard.
  public override var inputView: UIView? { emptyInputView }

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(claimFirstResponder),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      claimFirstResponder()
    } else if isFirstResponder {
      resignFirstResponder()
    }
  }

  public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    report(presses, phase: "down")
  }

  public override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    report(presses, phase: "up")
  }

  public override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
    report(presses, phase: "cancel")
  }

  private func report(_ presses: Set<UIPress>, phase: String) {
    for press in presses {
      var payload: [String: Any] = [
        "phase": phase,
        "pressType": press.type.rawValue,
        "timestamp": press.timestamp * 1000,
      ]
      if let key = press.key {
        payload["usage"] = key.keyCode.rawValue
        payload["characters"] = key.charactersIgnoringModifiers
        payload["modifiers"] = key.modifierFlags.rawValue
      }
      onPress(payload)
    }
  }

  @objc private func claimFirstResponder() {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window != nil, !self.isFirstResponder else { return }
      self.becomeFirstResponder()
    }
  }
}
