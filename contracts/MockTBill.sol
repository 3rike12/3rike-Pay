// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

/// TESTNET ONLY. Plain ERC-20 with 6 decimals, shared by the mocks below. Not audited.
abstract contract MockToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    function _mint(address to, uint256 v) internal {
        totalSupply += v;
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    function _burn(address from, uint256 v) internal {
        require(balanceOf[from] >= v, "balance");
        balanceOf[from] -= v;
        totalSupply -= v;
        emit Transfer(from, address(0), v);
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        emit Transfer(f, to, v);
        return true;
    }
}

/// A stand-in for a tokenized Treasury bill. One token is worth `nav()` of the payment token (6 decimals), which
/// starts at 1.000000 and grows at `rateBps` a year, so the holder earns "interest" as the price rises. Buy with the
/// payment token (USDC, or cNGN for a naira bill), redeem for it from the contract's own balance (the owner tops it up).
contract MockTBill is MockToken {
    IERC20 public immutable payToken;
    uint256 public immutable startedAt;
    uint256 public immutable rateBps;

    constructor(address payToken_, uint256 rateBps_, string memory name_, string memory symbol_) MockToken(name_, symbol_) {
        payToken = IERC20(payToken_);
        rateBps = rateBps_;
        startedAt = block.timestamp;
    }

    /// Payment-token units (6 decimals) one whole token is worth right now.
    function nav() public view returns (uint256) {
        return 1e6 + (1e6 * rateBps * (block.timestamp - startedAt)) / (10_000 * 365 days);
    }

    function buy(uint256 payIn) external returns (uint256 out) {
        out = (payIn * 1e6) / nav();
        require(out > 0, "too small");
        require(payToken.transferFrom(msg.sender, address(this), payIn), "payment failed");
        _mint(msg.sender, out);
    }

    function redeem(uint256 tokens) external returns (uint256 payOut) {
        payOut = (tokens * nav()) / 1e6;
        _burn(msg.sender, tokens);
        require(payToken.transfer(msg.sender, payOut), "reserve too low");
    }
}

/// A stand-in for cNGN, the naira stablecoin, with a built-in swap against USDC at a fixed rate (`ngnPerUsd`, 6
/// decimals: 1500_000000 means 1 USDC = 1500 cNGN). Swapping in mints cNGN, swapping out burns it and pays USDC from
/// this contract's USDC balance (the owner tops it up from a faucet). The owner can also mint cNGN for tests.
contract MockCNGN is MockToken {
    IERC20 public immutable usdc;
    address public immutable owner;
    uint256 public ngnPerUsd;

    constructor(address usdc_, uint256 ngnPerUsd_) MockToken("Mock Naira Stablecoin", "cNGN") {
        usdc = IERC20(usdc_);
        owner = msg.sender;
        ngnPerUsd = ngnPerUsd_;
    }

    function setRate(uint256 ngnPerUsd_) external {
        require(msg.sender == owner, "owner");
        ngnPerUsd = ngnPerUsd_;
    }

    function mint(address to, uint256 v) external {
        require(msg.sender == owner, "owner");
        _mint(to, v);
    }

    function swapFromUsdc(uint256 usdcIn) external returns (uint256 out) {
        out = (usdcIn * ngnPerUsd) / 1e6;
        require(out > 0, "too small");
        require(usdc.transferFrom(msg.sender, address(this), usdcIn), "usdc in failed");
        _mint(msg.sender, out);
    }

    function swapToUsdc(uint256 cngnIn) external returns (uint256 out) {
        out = (cngnIn * 1e6) / ngnPerUsd;
        _burn(msg.sender, cngnIn);
        require(usdc.transfer(msg.sender, out), "reserve too low");
    }
}
